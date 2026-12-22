import type { Store } from '../storage/database.js';
import { fail, fields, object } from '../core/security.js';
import {
  createBoardExtension,
  getBoardExtensionRow,
  validateBoardExtensionSlug,
  validateBoardExtensionTitle,
  type BoardExtensionDetailView,
} from './extensions.js';
import {
  boardScriptsRevision,
  saveBoardScript,
  type BoardScriptEntry,
} from './scripts.js';
import { independentBoardOrigin } from './state.js';

export interface BoardEditorTemplateMeta {
  id: 'delivery-overview' | 'ci-quality-report' | 'blank-responsive';
  name: string;
  description: string;
  default_slug: string;
  default_title: string;
  script_filename: string;
}

export const BOARD_EDITOR_TEMPLATES: readonly BoardEditorTemplateMeta[] = [
  {
    id: 'delivery-overview',
    name: '项目交付与质量总览',
    description: '与线上单仓看板一致的暖纸视觉体系（支持深浅色），内置指标卡组、交互式历史趋势折线图（PR/Issue/周度）、横向分布条、AI 洞察卡与可搜索可排序数据表格，全部读取真实快照与 $BOARD_DATA_DIR，零假数据。',
    default_slug: 'custom-overview',
    default_title: '交付总览',
    script_filename: 'build.mjs',
  },
  {
    id: 'ci-quality-report',
    name: 'CI 与测试质量报告',
    description: '复用线上看板风格，内置 CI 指标卡、历史通过率/耗时折线图、Workflow 成功率横向条形图、AI/OIDC 诊断洞察与可筛选可排序 Workflow/运行记录表格，全部源自真实数据。',
    default_slug: 'quality-report',
    default_title: '质量报告',
    script_filename: 'build.mjs',
  },
  {
    id: 'blank-responsive',
    name: '响应式组件起手页',
    description: '与线上看板同源样式的标准组件套件（头卡 + 指标卡组 + 历史折线图 + 分布条 + 可搜索排序表格），每个区块均带 data-board-block 标记，便于直接点选交给助手定制。',
    default_slug: 'custom-board',
    default_title: '自定义看板',
    script_filename: 'build.mjs',
  },
] as const;

// 1:1 visual parity with public-board/single-repo/static/style.css (warm paper palette,
// dataviz series colors, dark-mode support, tiles, cards, trend charts, bars, sortable tables).
const SHARED_CSS = `
:root {
  color-scheme: light;
  --page: #f9f9f7;
  --surface: #fcfcfb;
  --surface-2: #f3f2ee;
  --ink: #0b0b0b;
  --ink-2: #52514e;
  --muted: #898781;
  --grid: #e1e0d9;
  --axis: #c3c2b7;
  --border: rgba(11, 11, 11, 0.10);
  --s1: #2a78d6; --s2: #eb6834; --s3: #1baf7a; --s4: #eda100;
  --s5: #e87ba4; --s6: #008300; --s7: #4a3aa7; --s8: #e34948;
  --seq-1: #cde2fb; --seq-2: #9ec5f4; --seq-3: #6da7ec; --seq-4: #3987e5;
  --good: #0ca30c; --warning: #fab219; --serious: #ec835a; --critical: #d03b3b;
  --good-text: #006300;
  --link: #1c5cab;
  --radius: 10px;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --page: #0d0d0d; --surface: #1a1a19; --surface-2: #232322;
    --ink: #ffffff; --ink-2: #c3c2b7; --muted: #898781;
    --grid: #2c2c2a; --axis: #383835; --border: rgba(255, 255, 255, 0.10);
    --s1: #3987e5; --s2: #d95926; --s3: #199e70; --s4: #c98500;
    --s5: #d55181; --s6: #008300; --s7: #9085e9; --s8: #e66767;
    --seq-1: #184f95; --seq-2: #1c5cab; --seq-3: #256abf; --seq-4: #2a78d6;
    --good-text: #0ca30c; --link: #86b6ef;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif;
  font-size: 14px; line-height: 1.45; color: var(--ink); background: var(--page);
}
a { color: var(--link); text-decoration: none; }
a:hover { text-decoration: underline; }
code, .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; overflow-wrap: anywhere; }
.num { font-variant-numeric: tabular-nums; }
.muted { color: var(--muted); }
.small { font-size: 12px; }

.lp-page { padding: 18px 20px 36px; max-width: 1500px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
.section-head { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; margin: 10px 0 4px; }
.section-head h2 { font-size: 16px; margin: 0; font-weight: 650; }
.section-head .sub { color: var(--muted); font-size: 12.5px; }

.card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px 16px; min-width: 0; }
.card h3 { margin: 0 0 8px; font-size: 14px; font-weight: 600; display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.card h3 .sub { color: var(--muted); font-weight: 400; font-size: 12px; }
.card.health { border-left: 4px solid var(--good); }
.card.health.health-warn { border-left-color: var(--warning); }
.card.health.health-bad { border-left-color: var(--critical); }
.card.health.health-info { border-left-color: var(--s1); }
.hero-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; }
.hero-head h1 { margin: 0; font-size: 17px; font-weight: 650; line-height: 1.3; }
.hero-sub { margin: 4px 0 0; color: var(--ink-2); font-size: 13px; }
.hero-meta { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--grid); }

.badge {
  display: inline-flex; align-items: center; gap: 5px; padding: 1px 8px; border-radius: 999px;
  font-size: 11.5px; font-weight: 500; border: 1px solid var(--border); background: var(--surface-2); color: var(--ink-2);
  white-space: nowrap;
}
.badge::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--muted); flex: none; }
.badge.good::before { background: var(--good); }
.badge.bad::before { background: var(--critical); }
.badge.warn::before { background: var(--warning); }
.badge.info::before { background: var(--s1); }
.badge.none::before { display: none; }

.tiles { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); }
.tile { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 14px; min-width: 0; }
.tile .label { font-size: 12px; color: var(--ink-2); display: flex; justify-content: space-between; gap: 6px; }
.tile .value { font-size: 24px; font-weight: 650; margin-top: 2px; line-height: 1.15; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.tile .value small { font-size: 12px; font-weight: 400; color: var(--muted); margin-left: 4px; }
.tile .foot { font-size: 12px; color: var(--muted); margin-top: 3px; }
.tile.good .value { color: var(--good-text); }
.tile.bad .value { color: var(--critical); }
.tile.warn .value { color: #9a6700; }
@media (prefers-color-scheme: dark) { .tile.warn .value { color: var(--warning); } }

.grid { display: grid; gap: 12px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.empty { color: var(--muted); font-size: 13px; padding: 12px; border: 1px dashed var(--border); border-radius: 8px; background: var(--surface-2); }

/* Segmented controls & filters */
.seg { display: inline-flex; flex-wrap: wrap; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; background: var(--surface); max-width: 100%; }
.seg button { flex: none; white-space: nowrap; font: inherit; font-size: 12.5px; padding: 4px 10px; border: 0; background: transparent; color: var(--ink-2); cursor: pointer; }
.seg button + button { border-left: 1px solid var(--border); }
.seg button:hover { background: var(--surface-2); color: var(--ink); }
.seg button.on, .seg button[aria-pressed="true"] { background: var(--s1); color: #fff; font-weight: 550; }
.filters { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; justify-content: space-between; margin: 0 0 10px; }
.filters-left { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; min-width: 0; }
.filters input, .filters select { font: inherit; font-size: 13px; padding: 5px 8px; border: 1px solid var(--border); border-radius: 7px; background: var(--surface); color: var(--ink); max-width: 100%; }
.filters input[type="search"], .filters input[type="text"] { min-width: 200px; }

/* History Trend Chart (matching live single-repo board) */
.trend-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; margin-bottom: 8px; }
.trend-head h3 { margin: 0; }
.trend-controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; margin-bottom: 6px; }
.trend-legend { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0 4px; }
.trend-toggle { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface); color: var(--ink); font: inherit; font-size: 12px; cursor: pointer; }
.trend-toggle[aria-pressed="false"] { color: var(--muted); background: transparent; border-style: dashed; }
.trend-toggle[aria-pressed="false"] .trend-key { opacity: .25; }
.trend-key { width: 14px; height: 0; border-top: 2px solid var(--c); border-radius: 2px; }
.trend-chart { margin: 8px 0 0; min-width: 0; }
.trend-chart figcaption { font-size: 12px; color: var(--ink-2); margin-bottom: 4px; }
.trend-svg { display: block; width: 100%; max-width: 100%; height: auto; overflow: visible; }
.trend-grid { stroke: var(--grid); stroke-width: 1; }
.trend-tick { fill: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.trend-line { fill: none; stroke: var(--c); stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
.trend-area { fill: var(--c); opacity: 0.10; stroke: none; }
.trend-dot { fill: var(--c); stroke: var(--surface); stroke-width: 1.5; }
.trend-focus { fill: var(--c); stroke: var(--surface); stroke-width: 2; pointer-events: none; visibility: hidden; }
.trend-cross { stroke: var(--ink-2); stroke-width: 1; stroke-dasharray: 3 2; pointer-events: none; visibility: hidden; }
.trend-focus.on, .trend-cross.on { visibility: visible; }
.trend-hit { fill: transparent; cursor: crosshair; outline: none; }
.trend-note { margin: 8px 0 0; font-size: 12px; color: var(--muted); }
.trend-table { margin-top: 8px; font-size: 12.5px; }
.trend-table summary { cursor: pointer; color: var(--link); }
.trend-table .table-wrap { max-height: 240px; overflow: auto; margin-top: 6px; }

/* Horizontal Bars & Stacked Distribution */
.bars { display: grid; grid-template-columns: minmax(80px, max-content) minmax(0, 1fr) max-content; gap: 6px 10px; align-items: center; font-size: 12.5px; }
.bars .lbl { color: var(--ink-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 220px; }
.bars .track { height: 10px; background: var(--surface-2); border-radius: 4px; overflow: hidden; display: flex; gap: 2px; }
.bars .fill { height: 100%; background: var(--s1); border-radius: 4px; min-width: 2px; }
.bars .val { color: var(--ink); font-variant-numeric: tabular-nums; white-space: nowrap; }
.stack { display: flex; height: 12px; gap: 2px; border-radius: 4px; overflow: hidden; margin: 6px 0 8px; }
.stack span { display: block; height: 100%; min-width: 3px; border-radius: 3px; }
.legend { display: flex; gap: 10px 14px; flex-wrap: wrap; font-size: 12px; color: var(--ink-2); margin-bottom: 10px; }
.legend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 5px; vertical-align: -1px; }
.ratio { display: inline-block; width: 56px; height: 8px; background: var(--surface-2); border-radius: 4px; vertical-align: middle; overflow: hidden; margin-right: 6px; }
.ratio span { display: block; height: 100%; background: var(--s1); border-radius: 4px; }
.ratio.good span { background: var(--good); }
.ratio.warn span { background: var(--warning); }
.ratio.bad span { background: var(--critical); }

/* Insights list */
.insight-list { display: flex; flex-direction: column; gap: 8px; }
.insight-item { padding: 10px 12px; border-radius: 8px; background: var(--surface-2); border: 1px solid var(--border); min-width: 0; }
.insight-item h4 { margin: 0 0 3px; font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
.insight-item p { margin: 4px 0 0; font-size: 13px; color: var(--ink); overflow-wrap: anywhere; }
.insight-item pre { margin: 6px 0 0; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--ink); }

/* Sortable Data Table */
.table-wrap { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--grid); vertical-align: top; }
th { color: var(--ink-2); font-weight: 600; font-size: 12px; white-space: nowrap; position: sticky; top: 0; background: var(--surface); }
th.sortable { cursor: pointer; user-select: none; }
th.sortable:hover { color: var(--ink); }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
tr:hover td { background: var(--surface-2); }

.tooltip {
  position: fixed; z-index: 30; pointer-events: none; max-width: 340px;
  background: var(--ink); color: var(--page); padding: 6px 9px; border-radius: 6px;
  font-size: 12px; line-height: 1.4; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22);
  white-space: pre-line; display: none;
}
.tooltip.on { display: block; }

@media (max-width: 960px) {
  .grid { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 768px) {
  .lp-page { padding: 14px; }
}
@media (max-width: 520px) {
  .lp-page { padding: 12px; gap: 10px; }
  .card { padding: 12px; }
  .tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .tile .value { font-size: 20px; }
  .filters input[type="search"], .filters input[type="text"] { min-width: 0; width: 100%; }
  .bars { grid-template-columns: minmax(0, 100px) minmax(0, 1fr) max-content; }
  .lp-responsive-table thead { display: none; }
  .lp-responsive-table tbody tr { display: flex; flex-direction: column; gap: 4px; padding: 10px; border: 1px solid var(--border); border-radius: 8px; margin-bottom: 8px; background: var(--surface); }
  .lp-responsive-table tbody td { display: flex; justify-content: space-between; gap: 10px; padding: 2px 0; border: 0; text-align: right; }
  .lp-responsive-table tbody td::before { content: attr(data-label); color: var(--muted); font-size: 12px; font-weight: 600; text-align: left; flex-shrink: 0; }
}
`.trim();

export function buildStarterScriptSource(
  templateId: BoardEditorTemplateMeta['id'],
  title: string,
  slug: string,
): string {
  const safeTitle = JSON.stringify(title);
  const safeSlug = JSON.stringify(slug);
  const safeCss = JSON.stringify(SHARED_CSS);

  const pageConfig = templateId === 'ci-quality-report'
    ? {
        subtitle: '与线上单仓看板同源样式，汇总 CI 工作流健康、历史趋势、诊断洞察与明细表格；全部来自真实看板快照与 $BOARD_DATA_DIR，绝不填充假数据。',
        kpiSpecs: [
          { id: 'wf-active', label: '活跃工作流', def: '内置看板 CI 快照活跃工作流数' },
          { id: 'wf-alerts', label: 'CI 问题 / 告警', def: '当前需要关注的 CI 问题条数' },
          { id: 'ci-main-rate', label: '主干成功率', def: '默认分支近期 CI 运行成功率' },
          { id: 'ci-pr-rate', label: 'PR 触发成功率', def: 'PR 门禁 CI 运行成功率' },
          { id: 'ci-pass', label: '门禁首次通过率', def: 'delivery-health.json 近 7 天统计' },
          { id: 'data-files', label: '诊断数据文件', def: '$BOARD_DATA_DIR 当前真实文件数' },
        ],
        runtimeKind: 'ci',
        chartTitle: 'CI 与交付历史趋势',
        chartSub: '支持切换周度 CI 门禁趋势与近期运行耗时走势；悬停查看明细',
        distTitle: 'Workflow 成功率分布',
        distSub: '按内置 CI 快照统计',
        tableTitle: 'Workflow 健康与数据明细表',
        tableSub: '支持搜索过滤与点击表头排序',
      }
    : templateId === 'blank-responsive'
      ? {
          subtitle: '与线上单仓看板同源的标准响应式组件起手页（指标卡组 + 历史折线图 + 分布条 + 可搜索排序表格），每个区块均可直接点选并交给右侧助手定制。',
          kpiSpecs: [
            { id: 'open-issues', label: '开放 Issue', def: '实时读取内置快照 snapshot.json' },
            { id: 'open-prs', label: '开放 PR', def: '实时读取内置快照 snapshot.json' },
            { id: 'merged-7d', label: '近 7 天合入 PR', def: '实时读取 delivery-health.json' },
            { id: 'data-files', label: '看板数据文件', def: '$BOARD_DATA_DIR 实际文件数' },
          ],
          runtimeKind: 'blank',
          chartTitle: '历史趋势折线图',
          chartSub: '实时读取快照历史序列（支持时间范围与指标切换）',
          distTitle: '分类分布条形图',
          distSub: '展示真实快照标签或老化分布',
          tableTitle: '可搜索可排序数据表格',
          tableSub: '点击表头排序、输入关键字过滤',
        }
      : {
          subtitle: '与线上单仓看板风格一致的交付与质量总览：指标卡组、历史趋势图、老化/标签分布、AI 洞察与可排序明细表，全部数据源自真实快照与 $BOARD_DATA_DIR。',
          kpiSpecs: [
            { id: 'open-issues', label: '开放 Issue', def: '口径：内置看板快照当前开放 Issue' },
            { id: 'open-prs', label: '开放 PR', def: '口径：内置看板快照当前开放 PR' },
            { id: 'merged-7d', label: '7d 默认分支合入', def: '口径：delivery-health.json 近 7 天合入 PR' },
            { id: 'merge-p50', label: '合入耗时 P50', def: '口径：近 7 天默认分支 PR 合入中位耗时' },
            { id: 'ci-pass', label: 'CI 首次通过率', def: '口径：近 7 天 PR 门禁首次通过率' },
            { id: 'data-files', label: '已接入数据文件', def: '口径：$BOARD_DATA_DIR 当前真实文件数' },
          ],
          runtimeKind: 'delivery',
          chartTitle: '历史交付与流量趋势',
          chartSub: '可切换周度交付趋势、PR 每日趋势与 Issue 每日趋势，支持时间范围与系列开关',
          distTitle: '开放老化与标签分布',
          distSub: '来自实时快照与交付观测数据',
          tableTitle: '明细数据表',
          tableSub: '支持切换视图、关键字搜索与表头排序',
        };

  return `#!/usr/bin/env node
// LaunchPad Custom Public Board Starter Script (${templateId})
// Zero external dependencies; 1:1 visual parity with the live single-repo public board.
// Reads real $BOARD_DATA_DIR files at build time and live built-in snapshots
// (../../data/snapshot.json & ../../data/delivery-health.json) in the browser. Never fabricates data.
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { extname, join, posix } from 'node:path';

const OUT_DIR = process.env.BOARD_OUT_DIR || './out';
const DATA_DIR = process.env.BOARD_DATA_DIR || '';
const REPO = process.env.BOARD_REPO || 'repository';
const SLUG = process.env.BOARD_EXT_SLUG || ${safeSlug};
const RUN_MODE = process.env.BOARD_RUN_MODE || 'dry_run';
const PAGE_TITLE = ${safeTitle};
const CFG = ${JSON.stringify(pageConfig)};
const STYLES = ${safeCss};

const TEXT_EXTS = new Set(['.json', '.md', '.txt', '.csv', '.tsv', '.yaml', '.yml', '.jsonl']);

function escHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function scanBoardDataDir(rootDir) {
  const files = [];
  if (!rootDir) return files;
  async function walk(dir, prefix) {
    let list;
    try { list = await readdir(dir, { withFileTypes: true }); } catch { return; }
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of list) {
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        const info = await stat(full).catch(() => null);
        if (!info) continue;
        const ext = extname(rel).toLowerCase();
        let excerpt = null;
        let parsedJson = null;
        if (TEXT_EXTS.has(ext) && info.size <= 256 * 1024) {
          const text = await readFile(full, 'utf8').catch(() => '');
          if (ext === '.json') {
            try { parsedJson = JSON.parse(text); } catch { parsedJson = null; }
          }
          excerpt = text.trim().slice(0, 800);
        }
        files.push({
          path: rel,
          bytes: info.size,
          updated_at: info.mtime.toISOString(),
          ext: ext || 'file',
          excerpt,
          summary: parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)
            ? (parsedJson.summary || parsedJson.verdict || parsedJson.headline || parsedJson.conclusion || null)
            : null,
        });
      }
    }
  }
  await walk(rootDir, '');
  return files;
}

const dataFiles = await scanBoardDataDir(DATA_DIR);
const builtAt = new Date().toISOString();

const payload = {
  repo: REPO,
  slug: SLUG,
  title: PAGE_TITLE,
  run_mode: RUN_MODE,
  built_at: builtAt,
  data_files: dataFiles.map(({ path, bytes, updated_at, ext, summary, excerpt }) => ({
    path,
    bytes,
    updated_at,
    ext,
    summary,
    excerpt,
  })),
};

const kpiCardsHtml = CFG.kpiSpecs.map(spec => {
  const initialVal = spec.id === 'data-files' ? String(dataFiles.length) : '—';
  return '<article class="tile" data-board-block="kpi-' + escHtml(spec.id) + '">'
    + '<div class="label"><span>' + escHtml(spec.label) + '</span></div>'
    + '<div class="value" data-kpi-value="' + escHtml(spec.id) + '">' + escHtml(initialVal) + '</div>'
    + '<div class="foot">' + escHtml(spec.def) + '</div>'
    + '</article>';
}).join('');

const insightItemsHtml = dataFiles.length
  ? dataFiles.slice(0, 8).map((file, idx) => {
      const body = file.summary
        ? '<p>' + escHtml(file.summary) + '</p>'
        : (file.excerpt ? '<pre>' + escHtml(file.excerpt) + '</pre>' : '<p class="muted small">二进制或空文件（' + file.bytes + ' B）</p>');
      return '<article class="insight-item" data-board-block="data-item-' + idx + '">'
        + '<h4>' + escHtml(file.path) + '</h4>'
        + '<div class="muted small">' + file.bytes + ' B · ' + escHtml(file.updated_at.slice(0, 19).replace('T', ' ')) + ' UTC</div>'
        + body
        + '</article>';
    }).join('')
  : '<div class="empty">当前 $BOARD_DATA_DIR 暂无数据文件。可在编辑器顶栏点击「AI 刷新」绑定 AI 数据回写规则，或在看板设置中配置 GitHub Actions OIDC 上传后自动刷新。</div>';

const initialFilesTableHtml = dataFiles.length
  ? '<div class="table-wrap"><table class="lp-responsive-table"><thead><tr><th>文件路径</th><th class="num">大小</th><th>更新时间</th></tr></thead><tbody>'
    + dataFiles.map(file =>
        '<tr>'
        + '<td data-label="文件路径" class="mono">' + escHtml(file.path) + '</td>'
        + '<td data-label="大小" class="num">' + file.bytes + ' B</td>'
        + '<td data-label="更新时间">' + escHtml(file.updated_at.slice(0, 19).replace('T', ' ')) + ' UTC</td>'
        + '</tr>'
      ).join('')
    + '</tbody></table></div>'
  : '<div class="empty">暂无已接入的 $BOARD_DATA_DIR 文件；加载实时快照后可切换到快照明细视图。</div>';

const html = \`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>\${escHtml(PAGE_TITLE)} · \${escHtml(REPO)}</title>
  <link rel="stylesheet" href="./styles.css">
</head>
<body>
  <main class="lp-page">
    <header class="card health health-info" id="hero-card" data-board-block="hero-summary" data-block-title="\${escHtml(PAGE_TITLE)}">
      <div class="hero-head">
        <h1>\${escHtml(PAGE_TITLE)}</h1>
        <span class="badge info" id="snapshot-status-pill">正在同步看板快照…</span>
      </div>
      <p class="hero-sub">\${escHtml(CFG.subtitle)}</p>
      <div class="hero-meta">
        <span class="badge none">仓库：\${escHtml(REPO)}</span>
        <span class="badge none">标签：\${escHtml(SLUG)}</span>
        <span class="badge none">构建：\${escHtml(builtAt.slice(0, 19).replace('T', ' '))} UTC</span>
        <span class="badge none" id="snapshot-updated-pill">客观快照：待读取</span>
      </div>
    </header>

    <section data-board-block="kpi-grid" data-block-title="关键客观指标">
      <div class="section-head">
        <h2>关键客观指标</h2>
        <span class="sub">所有指标均附统计口径；暂无采集数据时显示“—”</span>
      </div>
      <div class="tiles">\${kpiCardsHtml}</div>
    </section>

    <section class="card trend-card" data-board-block="history-trend-chart" data-block-title="\${escHtml(CFG.chartTitle)}">
      <div class="trend-head">
        <h3>\${escHtml(CFG.chartTitle)}<span class="sub">\${escHtml(CFG.chartSub)}</span></h3>
        <div class="seg" id="chart-mode-seg" role="group" aria-label="图表指标切换"></div>
      </div>
      <div id="history-chart-body"><div class="empty">正在读取实时看板快照历史序列…</div></div>
    </section>

    <div class="grid" data-board-block="distribution-and-insights" data-block-title="分布图表与 AI 洞察">
      <section class="card" data-board-block="distribution-bars" data-block-title="\${escHtml(CFG.distTitle)}">
        <h3>\${escHtml(CFG.distTitle)}<span class="sub">\${escHtml(CFG.distSub)}</span></h3>
        <div id="distribution-body"><div class="empty">正在读取分布统计…</div></div>
      </section>

      <section class="card" data-board-block="ai-insights" data-block-title="AI 洞察与数据报告">
        <h3>AI 洞察与看板数据<span class="sub">$BOARD_DATA_DIR（共 \${dataFiles.length} 个文件）</span></h3>
        <div class="insight-list">\${insightItemsHtml}</div>
      </section>
    </div>

    <section class="card" data-board-block="data-inventory" data-block-title="\${escHtml(CFG.tableTitle)}">
      <div class="trend-head">
        <h3>\${escHtml(CFG.tableTitle)}<span class="sub">\${escHtml(CFG.tableSub)}</span></h3>
        <div class="seg" id="table-mode-seg" role="group" aria-label="数据表切换"></div>
      </div>
      <div class="filters">
        <div class="filters-left">
          <input type="search" id="table-search" placeholder="搜索表格关键字…" aria-label="搜索表格关键字">
        </div>
        <span class="muted small" id="table-count">共 \${dataFiles.length} 条</span>
      </div>
      <div id="data-table-body">\${initialFilesTableHtml}</div>
    </section>
  </main>
  <div id="lp-tooltip" class="tooltip" role="tooltip"></div>
  <script src="./app.js" defer></script>
</body>
</html>
\`;

const clientJs = \`(() => {
  'use strict';
  const RUNTIME_KIND = \${JSON.stringify(CFG.runtimeKind)};
  const BUILT_DATA_FILES = \${JSON.stringify(payload.data_files)};

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtNum = (v) => (v == null || Number.isNaN(Number(v)) ? '—' : Number(v).toLocaleString('zh-CN'));
  const fmtPct = (v) => (v == null || Number.isNaN(Number(v)) ? '—' : Number(v).toFixed(1) + '%');
  const fmtHours = (h) => {
    if (h == null || Number.isNaN(Number(h))) return '—';
    const num = Number(h);
    if (num * 60 < 1) return '<1 分钟';
    if (num < 1) return Math.round(num * 60) + ' 分钟';
    if (num < 48) return num.toFixed(1) + ' 小时';
    return (num / 24).toFixed(1) + ' 天';
  };
  const fmtDur = (s) => {
    if (s == null || Number.isNaN(Number(s))) return '—';
    const sec = Math.round(Number(s));
    if (sec < 60) return sec + 's';
    if (sec < 3600) return Math.floor(sec / 60) + 'm ' + (sec % 60) + 's';
    return Math.floor(sec / 3600) + 'h ' + Math.floor((sec % 3600) / 60) + 'm';
  };
  const addDays = (startIso, offset) => {
    const d = new Date(startIso + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + offset);
    return d.toISOString().slice(0, 10);
  };
  const shortDay = (iso) => {
    const m = /^(\\\\d{4})-(\\\\d{2})-(\\\\d{2})/.exec(String(iso || ''));
    return m ? Number(m[2]) + '/' + Number(m[3]) : String(iso || '—').slice(0, 10);
  };

  const state = {
    snap: null,
    deliv: null,
    chartMode: RUNTIME_KIND === 'ci' ? 'weekly_ci' : 'prs',
    chartRange: 30,
    hiddenSeries: new Set(),
    tableMode: 'auto',
    tableQuery: '',
    tableSort: { key: '', dir: 'desc' },
  };

  const tipEl = document.getElementById('lp-tooltip');
  const showTip = (text, x, y) => {
    if (!tipEl || !text) return;
    tipEl.textContent = text;
    tipEl.classList.add('on');
    tipEl.style.left = Math.max(8, Math.min(x + 14, window.innerWidth - tipEl.offsetWidth - 8)) + 'px';
    tipEl.style.top = Math.max(8, Math.min(y + 14, window.innerHeight - tipEl.offsetHeight - 8)) + 'px';
  };
  const hideTip = () => { if (tipEl) tipEl.classList.remove('on'); };

  const setKpi = (id, val, tone = '') => {
    const el = document.querySelector('[data-kpi-value="' + id + '"]');
    if (!el) return;
    el.textContent = val == null || val === '' ? '—' : String(val);
    const tile = el.closest('.tile');
    if (tile) {
      tile.classList.remove('good', 'warn', 'bad');
      if (tone) tile.classList.add(tone);
    }
  };

  // --- Reusable SVG History Chart Component (matching live public board) ---
  function countScale(maxVal) {
    if (maxVal <= 4) return { max: Math.max(1, Math.ceil(maxVal)), step: 1 };
    const power = 10 ** Math.floor(Math.log10(maxVal / 4));
    const step = [1, 2, 5, 10].map(u => u * power).find(s => maxVal / s <= 4) || power * 10;
    return { max: Math.ceil(maxVal / step) * step, step };
  }

  function buildChartDatasets() {
    const datasets = {};
    const prTrend = state.snap?.sections?.prs?.data?.trend;
    if (prTrend && Array.isArray(prTrend.open) && prTrend.open.length) {
      const dates = prTrend.open.map((_, i) => addDays(prTrend.start, i));
      datasets.prs = {
        id: 'prs',
        label: 'PR 每日趋势',
        unit: '',
        dates,
        supportsRange: true,
        series: [
          { key: 'opened', label: '新增 PR', color: 's1', values: prTrend.opened || [] },
          { key: 'merged', label: '合入 PR', color: 's3', values: prTrend.merged || [] },
          { key: 'open', label: '开放存量', color: 's4', values: prTrend.open || [] },
        ],
        note: '数据来源：内置快照 sections.prs.data.trend（按 UTC 日期统计）。',
      };
    }
    const issTrend = state.snap?.sections?.issues?.data?.trend;
    if (issTrend && Array.isArray(issTrend.open) && issTrend.open.length) {
      const dates = issTrend.open.map((_, i) => addDays(issTrend.start, i));
      datasets.issues = {
        id: 'issues',
        label: 'Issue 每日趋势',
        unit: '',
        dates,
        supportsRange: true,
        series: [
          { key: 'opened', label: '新增 Issue', color: 's1', values: issTrend.opened || [] },
          { key: 'closed', label: '关闭 Issue', color: 's2', values: issTrend.closed || [] },
          { key: 'open', label: '开放存量', color: 's4', values: issTrend.open || [] },
        ],
        note: '数据来源：内置快照 sections.issues.data.trend（按 UTC 日期统计）。',
      };
    }
    const weekly = Array.isArray(state.deliv?.weekly_trend)
      ? state.deliv.weekly_trend.filter(p => p && typeof p === 'object')
      : [];
    if (weekly.length) {
      const dates = weekly.map(p => String(p.week_start || '').slice(0, 10));
      datasets.weekly = {
        id: 'weekly',
        label: '周度交付趋势',
        unit: '',
        dates,
        supportsRange: false,
        series: [
          { key: 'merged_count', label: '周合入 PR 数', color: 's1', values: weekly.map(p => Number(p.merged_count ?? 0)) },
        ],
        note: '数据来源：delivery-health.json weekly_trend（近 12 周默认分支合入序列）。',
      };
      if (weekly.some(p => typeof p.ci_first_pass_rate_pct === 'number')) {
        datasets.weekly_ci = {
          id: 'weekly_ci',
          label: '周度 CI 通过率',
          unit: '%',
          dates,
          supportsRange: false,
          series: [
            { key: 'ci_first_pass_rate_pct', label: 'CI 首次通过率 (%)', color: 's3', values: weekly.map(p => Number(p.ci_first_pass_rate_pct ?? 0)) },
          ],
          note: '数据来源：delivery-health.json weekly_trend（近 12 周 PR 门禁首次通过率）。',
        };
      }
    }
    const ciRuns = Array.isArray(state.snap?.sections?.ci?.data?.recent_runs)
      ? state.snap.sections.ci.data.recent_runs.filter(r => typeof r?.duration_s === 'number').slice(0, 30).reverse()
      : [];
    if (ciRuns.length) {
      datasets.ci_runs = {
        id: 'ci_runs',
        label: '近期 CI 运行耗时',
        unit: 's',
        dates: ciRuns.map(r => String(r.created_at || '').slice(0, 10)),
        supportsRange: false,
        series: [
          { key: 'duration_s', label: '单次耗时 (s)', color: 's2', values: ciRuns.map(r => Number(r.duration_s || 0)) },
        ],
        note: '数据来源：内置快照 sections.ci.data.recent_runs（最近 30 次 CI 运行耗时）。',
      };
    }
    return datasets;
  }

  function renderHistoryChart() {
    const seg = document.getElementById('chart-mode-seg');
    const body = document.getElementById('history-chart-body');
    if (!seg || !body) return;

    const datasets = buildChartDatasets();
    const keys = Object.keys(datasets);
    if (!keys.length) {
      seg.innerHTML = '';
      body.innerHTML = '<div class="empty">当前尚未采集到历史时间序列数据（snapshot.json 每日趋势或 delivery-health.json 周度趋势）。开启本项目公开看板并完成采集后，此处将自动绘制交互式历史折线图。</div>';
      return;
    }
    if (!datasets[state.chartMode]) state.chartMode = keys[0];
    const ds = datasets[state.chartMode];

    seg.innerHTML = keys.map(k =>
      '<button type="button" class="' + (k === ds.id ? 'on' : '') + '" data-chart-mode="' + esc(k) + '" aria-pressed="' + (k === ds.id) + '">' + esc(datasets[k].label) + '</button>'
    ).join('');

    const total = ds.dates.length;
    const lo = ds.supportsRange && state.chartRange !== 'all' ? Math.max(0, total - Number(state.chartRange)) : 0;
    const hi = total - 1;
    const count = hi - lo + 1;
    const shownSeries = ds.series.filter(s => !state.hiddenSeries.has(ds.id + ':' + s.key));

    const rangeHtml = ds.supportsRange
      ? '<div class="seg" role="group" aria-label="时间范围">'
        + [[7, '近 7 天'], [30, '近 30 天'], [90, '近 90 天'], ['all', '全部']].map(([r, lbl]) =>
            '<button type="button" class="' + (state.chartRange === r ? 'on' : '') + '" data-chart-range="' + r + '" aria-pressed="' + (state.chartRange === r) + '">' + lbl + '</button>'
          ).join('')
        + '</div>'
      : '<span class="muted small">共 ' + count + ' 个采样点</span>';

    const legendHtml = '<div class="trend-legend" role="group" aria-label="切换图表系列">'
      + ds.series.map(s => {
          const on = !state.hiddenSeries.has(ds.id + ':' + s.key);
          return '<button type="button" class="trend-toggle" data-chart-series="' + esc(s.key) + '" aria-pressed="' + on + '">'
            + '<span class="trend-key" style="--c: var(--' + s.color + ')"></span>' + esc(s.label) + '</button>';
        }).join('')
      + '</div>';

    const width = Math.max(300, Math.floor(body.clientWidth || 720));
    const height = 210;
    const left = 46, right = 16, top = 12, bottom = 26;
    const allVals = shownSeries.flatMap(s => s.values.slice(lo, hi + 1).map(v => Number(v || 0)));
    const maxRaw = ds.unit === '%' ? Math.max(100, ...allVals, 1) : Math.max(0, ...allVals, 1);
    const { max, step } = ds.unit === '%' ? { max: 100, step: 25 } : countScale(maxRaw);
    const xAt = (idx) => (count > 1 ? left + ((idx - lo) * (width - left - right)) / (count - 1) : (left + width - right) / 2);
    const yAt = (val) => top + (1 - Math.max(0, Number(val || 0)) / max) * (height - top - bottom);

    const gridHtml = Array.from({ length: Math.round(max / step) + 1 }, (_, i) => i * step).map(v =>
      '<line class="trend-grid" x1="' + left + '" x2="' + (width - right) + '" y1="' + yAt(v).toFixed(1) + '" y2="' + yAt(v).toFixed(1) + '"></line>'
      + '<text class="trend-tick" x="' + (left - 6) + '" y="' + (yAt(v) + 4).toFixed(1) + '" text-anchor="end">'
      + esc(ds.unit === '%' ? v + '%' : ds.unit === 's' ? fmtDur(v) : fmtNum(v)) + '</text>'
    ).join('');

    const every = Math.max(1, Math.ceil((count * 60) / Math.max(1, width - left - right)));
    const xTicks = [];
    for (let i = hi; i >= lo; i -= every) xTicks.push(i);
    const axisHtml = xTicks.map(i =>
      '<text class="trend-tick" x="' + xAt(i).toFixed(1) + '" y="' + (height - 6) + '" text-anchor="middle">' + esc(shortDay(ds.dates[i])) + '</text>'
    ).join('');

    const linesHtml = shownSeries.map(s => {
      const pts = s.values.slice(lo, hi + 1).map((v, off) => xAt(lo + off).toFixed(1) + ',' + yAt(v).toFixed(1));
      const areaPts = pts.length > 1
        ? xAt(lo).toFixed(1) + ',' + (height - bottom) + ' ' + pts.join(' ') + ' ' + xAt(hi).toFixed(1) + ',' + (height - bottom)
        : '';
      const dots = count <= 35
        ? pts.map(p => { const [x, y] = p.split(','); return '<circle class="trend-dot" cx="' + x + '" cy="' + y + '" r="3" style="--c: var(--' + s.color + ')"></circle>'; }).join('')
        : '';
      return (areaPts && shownSeries.length === 1 ? '<polygon class="trend-area" points="' + areaPts + '" style="--c: var(--' + s.color + ')"></polygon>' : '')
        + (pts.length > 1 ? '<polyline class="trend-line" points="' + pts.join(' ') + '" style="--c: var(--' + s.color + ')"></polyline>' : '')
        + dots;
    }).join('');

    const focusHtml = shownSeries.map(s =>
      '<circle class="trend-focus" r="4.5" style="--c: var(--' + s.color + ')" data-focus-key="' + esc(s.key) + '"></circle>'
    ).join('');

    const svgHtml = shownSeries.length
      ? '<figure class="trend-chart"><svg class="trend-svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="' + esc(ds.label) + '">'
        + gridHtml + axisHtml + linesHtml
        + '<line class="trend-cross" y1="' + top + '" y2="' + (height - bottom) + '"></line>'
        + focusHtml
        + '<rect class="trend-hit" x="' + left + '" y="0" width="' + Math.max(1, width - left - right) + '" height="' + height + '" tabindex="0"></rect>'
        + '</svg></figure>'
      : '<div class="empty">所有系列均已隐藏，请点击上方图例重新打开。</div>';

    const rawRows = Array.from({ length: count }, (_, off) => hi - off).map(i =>
      '<tr><td>' + esc(ds.dates[i]) + '</td>' + ds.series.map(s => {
        const val = s.values[i];
        return '<td class="num">' + esc(ds.unit === '%' ? fmtPct(val) : ds.unit === 's' ? fmtDur(val) : fmtNum(val)) + '</td>';
      }).join('') + '</tr>'
    ).join('');

    body.innerHTML = '<div class="trend-controls">' + rangeHtml + legendHtml + '</div>'
      + svgHtml
      + '<p class="trend-note">' + esc(ds.note) + '</p>'
      + '<details class="trend-table"><summary>查看按周期原始数据（' + count + ' 条）</summary>'
      + '<div class="table-wrap"><table><thead><tr><th>日期</th>'
      + ds.series.map(s => '<th class="num">' + esc(s.label) + '</th>').join('')
      + '</tr></thead><tbody>' + rawRows + '</tbody></table></div></details>';

    const hit = body.querySelector('.trend-hit');
    const svg = body.querySelector('.trend-svg');
    if (hit && svg && shownSeries.length) {
      const updateHover = (idx, clientX, clientY) => {
        const clamped = Math.max(lo, Math.min(hi, idx));
        const x = xAt(clamped);
        const cross = svg.querySelector('.trend-cross');
        if (cross) { cross.setAttribute('x1', x.toFixed(1)); cross.setAttribute('x2', x.toFixed(1)); cross.classList.add('on'); }
        shownSeries.forEach(s => {
          const dot = svg.querySelector('[data-focus-key="' + s.key + '"]');
          if (dot) {
            dot.setAttribute('cx', x.toFixed(1));
            dot.setAttribute('cy', yAt(s.values[clamped]).toFixed(1));
            dot.classList.add('on');
          }
        });
        const tipLines = [ds.dates[clamped], ...shownSeries.map(s => {
          const val = s.values[clamped];
          return s.label + '：' + (ds.unit === '%' ? fmtPct(val) : ds.unit === 's' ? fmtDur(val) : fmtNum(val));
        })];
        showTip(tipLines.join('\\\\n'), clientX, clientY);
      };
      hit.addEventListener('mousemove', (ev) => {
        const box = hit.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (ev.clientX - box.left) / Math.max(1, box.width)));
        const idx = lo + Math.round(ratio * Math.max(0, count - 1));
        updateHover(idx, ev.clientX, ev.clientY);
      });
      hit.addEventListener('mouseleave', () => {
        svg.querySelectorAll('.trend-cross, .trend-focus').forEach(el => el.classList.remove('on'));
        hideTip();
      });
    }
  }

  // --- Reusable Horizontal Distribution & Stacked Bar Component ---
  function renderDistributionBars() {
    const box = document.getElementById('distribution-body');
    if (!box) return;

    if (RUNTIME_KIND === 'ci') {
      const wfs = Array.isArray(state.snap?.sections?.ci?.data?.workflows) ? state.snap.sections.ci.data.workflows : [];
      if (wfs.length) {
        const top = wfs.slice(0, 8);
        box.innerHTML = '<div class="bars">' + top.map(w => {
          const rate = Number(w.all?.success_rate ?? 0);
          const color = rate >= 80 ? 'var(--good)' : rate >= 50 ? 'var(--warning)' : 'var(--critical)';
          return '<span class="lbl" title="' + esc(w.name) + '">' + esc(w.name) + '</span>'
            + '<span class="track"><span class="fill" style="width:' + Math.max(0, Math.min(100, rate)) + '%;background:' + color + '"></span></span>'
            + '<span class="val">' + fmtPct(w.all?.success_rate) + ' (' + fmtNum(w.all?.total) + ')</span>';
        }).join('') + '</div>';
        return;
      }
    }

    const aging = state.deliv?.observability?.wip?.aging_buckets;
    if (aging && typeof aging === 'object') {
      const items = [
        { label: '< 24 小时', value: Number(aging.lt_24h || 0), color: 'var(--s3)' },
        { label: '1 ~ 3 天', value: Number(aging.d1_3 || 0), color: 'var(--s1)' },
        { label: '3 ~ 7 天', value: Number(aging.d3_7 || 0), color: 'var(--s4)' },
        { label: '> 7 天', value: Number(aging.gt_7d || 0), color: 'var(--s2)' },
      ];
      const total = items.reduce((a, b) => a + b.value, 0);
      if (total > 0) {
        const max = Math.max(...items.map(i => i.value), 1);
        box.innerHTML = '<div class="stack">' + items.filter(i => i.value > 0).map(i =>
            '<span style="width:' + ((i.value / total) * 100).toFixed(1) + '%;background:' + i.color + '"></span>'
          ).join('') + '</div>'
          + '<div class="legend">' + items.map(i => '<span><i style="background:' + i.color + '"></i>' + esc(i.label) + ' ' + fmtNum(i.value) + '</span>').join('') + '</div>'
          + '<div class="bars">' + items.map(i =>
              '<span class="lbl">' + esc(i.label) + '</span>'
              + '<span class="track"><span class="fill" style="width:' + ((i.value / max) * 100).toFixed(1) + '%;background:' + i.color + '"></span></span>'
              + '<span class="val">' + fmtNum(i.value) + '</span>'
            ).join('') + '</div>';
        return;
      }
    }

    const labels = Array.isArray(state.snap?.sections?.issues?.data?.labels) ? state.snap.sections.issues.data.labels.slice(0, 8) : [];
    if (labels.length) {
      const max = Math.max(...labels.map(l => Number(l.count || 0)), 1);
      box.innerHTML = '<div class="bars">' + labels.map(l =>
        '<span class="lbl" title="' + esc(l.name) + '">' + esc(l.name) + '</span>'
        + '<span class="track"><span class="fill" style="width:' + ((Number(l.count || 0) / max) * 100).toFixed(1) + '%;background:#' + esc(l.color || '2a78d6') + '"></span></span>'
        + '<span class="val">' + fmtNum(l.count) + '</span>'
      ).join('') + '</div>';
      return;
    }

    if (BUILT_DATA_FILES.length) {
      const byExt = new Map();
      BUILT_DATA_FILES.forEach(f => byExt.set(f.ext || 'file', (byExt.get(f.ext || 'file') || 0) + 1));
      const rows = [...byExt.entries()].sort((a, b) => b[1] - a[1]);
      const max = Math.max(...rows.map(r => r[1]), 1);
      box.innerHTML = '<div class="bars">' + rows.map(([ext, cnt], i) =>
        '<span class="lbl">' + esc(ext) + '</span>'
        + '<span class="track"><span class="fill" style="width:' + ((cnt / max) * 100).toFixed(1) + '%;background:var(--s' + ((i % 4) + 1) + ')"></span></span>'
        + '<span class="val">' + fmtNum(cnt) + ' 个文件</span>'
      ).join('') + '</div>';
      return;
    }

    box.innerHTML = '<div class="empty">暂无可绘制的真实分布数据；完成看板快照采集或写入 $BOARD_DATA_DIR 后自动展示。</div>';
  }

  // --- Reusable Searchable & Sortable Data Table Component ---
  function buildTableModes() {
    const modes = [];
    if (RUNTIME_KIND === 'ci') {
      const wfs = state.snap?.sections?.ci?.data?.workflows || [];
      if (wfs.length) {
        modes.push({
          id: 'workflows',
          label: 'Workflow 清单',
          defaultSort: { key: 'failures_7d', dir: 'desc' },
          cols: [
            { key: 'name', label: 'Workflow', get: r => r.name || '', render: r => '<strong>' + esc(r.name) + '</strong><div class="muted small mono">' + esc(r.path) + '</div>' },
            { key: 'rate', label: '总体成功率', num: true, get: r => r.all?.success_rate ?? -1, render: r => {
              const rate = r.all?.success_rate;
              const tone = rate == null ? '' : rate >= 80 ? 'good' : rate >= 50 ? 'warn' : 'bad';
              return '<span class="ratio ' + tone + '"><span style="width:' + Math.max(0, Math.min(100, Number(rate || 0))) + '%"></span></span>' + fmtPct(rate);
            } },
            { key: 'failures_7d', label: '7 天失败', num: true, get: r => Number(r.failures_7d || 0), render: r => fmtNum(r.failures_7d) },
            { key: 'median', label: '中位耗时', num: true, get: r => r.all?.median_duration_s ?? -1, render: r => fmtDur(r.all?.median_duration_s) },
            { key: 'p90', label: 'P90 耗时', num: true, get: r => r.all?.p90_duration_s ?? -1, render: r => fmtDur(r.all?.p90_duration_s) },
          ],
          rows: wfs,
          searchText: r => (r.name || '') + ' ' + (r.path || '') + ' ' + (r.state || ''),
        });
      }
    }
    const mergedPrs = state.snap?.sections?.prs?.data?.recent_merged || [];
    if (mergedPrs.length) {
      modes.push({
        id: 'merged_prs',
        label: '最近合入 PR',
        defaultSort: { key: 'merged_at', dir: 'desc' },
        cols: [
          { key: 'number', label: '#', num: true, get: r => Number(r.number || 0), render: r => r.url ? '<a href="' + esc(r.url) + '" target="_blank" rel="noopener">#' + r.number + '</a>' : '#' + r.number },
          { key: 'title', label: '标题', get: r => r.title || '', render: r => esc(r.title) + '<div class="muted small">' + esc(r.author || '—') + '</div>' },
          { key: 'time_to_merge_h', label: '开到合入', num: true, get: r => r.time_to_merge_h ?? -1, render: r => fmtHours(r.time_to_merge_h) },
          { key: 'merged_at', label: '合入时间', get: r => r.merged_at || '', render: r => esc(String(r.merged_at || '—').slice(0, 16).replace('T', ' ')) },
        ],
        rows: mergedPrs,
        searchText: r => '#' + r.number + ' ' + (r.title || '') + ' ' + (r.author || ''),
      });
    }
    const weekly = Array.isArray(state.deliv?.weekly_trend) ? state.deliv.weekly_trend : [];
    if (weekly.length) {
      modes.push({
        id: 'weekly_rows',
        label: '周度趋势明细',
        defaultSort: { key: 'week_start', dir: 'desc' },
        cols: [
          { key: 'week_start', label: '周起点 (UTC)', get: r => r.week_start || '', render: r => esc(String(r.week_start || '—').slice(0, 10)) },
          { key: 'merged_count', label: '合入数', num: true, get: r => Number(r.merged_count ?? 0), render: r => fmtNum(r.merged_count) },
          { key: 'merge_p50_hours', label: '合入 P50', num: true, get: r => r.merge_p50_hours ?? -1, render: r => fmtHours(r.merge_p50_hours) },
          { key: 'ci_first_pass_rate_pct', label: 'CI 首次通过率', num: true, get: r => r.ci_first_pass_rate_pct ?? -1, render: r => fmtPct(r.ci_first_pass_rate_pct) },
        ],
        rows: weekly,
        searchText: r => String(r.week_start || ''),
      });
    }
    modes.push({
      id: 'data_files',
      label: '数据文件清单',
      defaultSort: { key: 'updated_at', dir: 'desc' },
      cols: [
        { key: 'path', label: '文件路径', get: r => r.path || '', render: r => '<span class="mono">' + esc(r.path) + '</span>' },
        { key: 'ext', label: '类型', get: r => r.ext || '', render: r => '<span class="badge none">' + esc(r.ext) + '</span>' },
        { key: 'bytes', label: '大小', num: true, get: r => Number(r.bytes || 0), render: r => fmtNum(r.bytes) + ' B' },
        { key: 'updated_at', label: '更新时间 (UTC)', get: r => r.updated_at || '', render: r => esc(String(r.updated_at || '—').slice(0, 19).replace('T', ' ')) },
      ],
      rows: BUILT_DATA_FILES,
      searchText: r => (r.path || '') + ' ' + (r.ext || '') + ' ' + (r.summary || ''),
    });
    return modes;
  }

  function renderDataTable() {
    const seg = document.getElementById('table-mode-seg');
    const body = document.getElementById('data-table-body');
    const countEl = document.getElementById('table-count');
    if (!seg || !body) return;

    const modes = buildTableModes();
    if (state.tableMode === 'auto' || !modes.some(m => m.id === state.tableMode)) {
      state.tableMode = modes[0].id;
      state.tableSort = { ...modes[0].defaultSort };
    }
    const active = modes.find(m => m.id === state.tableMode) || modes[0];
    if (!state.tableSort.key) state.tableSort = { ...active.defaultSort };

    seg.innerHTML = modes.map(m =>
      '<button type="button" class="' + (m.id === active.id ? 'on' : '') + '" data-table-mode="' + esc(m.id) + '" aria-pressed="' + (m.id === active.id) + '">' + esc(m.label) + '</button>'
    ).join('');

    const q = state.tableQuery.trim().toLowerCase();
    let rows = active.rows.slice();
    if (q) rows = rows.filter(r => active.searchText(r).toLowerCase().includes(q));

    const sortCol = active.cols.find(c => c.key === state.tableSort.key);
    if (sortCol) {
      const mul = state.tableSort.dir === 'asc' ? 1 : -1;
      rows.sort((a, b) => {
        const va = sortCol.get(a), vb = sortCol.get(b);
        if (va === vb) return 0;
        return (va > vb ? 1 : -1) * mul;
      });
    }

    if (countEl) countEl.textContent = '共 ' + rows.length + ' / ' + active.rows.length + ' 条';
    if (!rows.length) {
      body.innerHTML = '<div class="empty">' + (q ? '没有匹配“' + esc(state.tableQuery) + '”的记录。' : '当前视图暂无数据记录。') + '</div>';
      return;
    }

    const headHtml = active.cols.map(c => {
      const activeSort = state.tableSort.key === c.key;
      const ariaSort = activeSort ? (state.tableSort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
      const mark = activeSort ? (state.tableSort.dir === 'asc' ? ' ▲' : ' ▼') : '';
      return '<th class="sortable' + (c.num ? ' num' : '') + '" data-sort-key="' + esc(c.key) + '" aria-sort="' + ariaSort + '">' + esc(c.label) + mark + '</th>';
    }).join('');
    const rowsHtml = rows.slice(0, 50).map(r =>
      '<tr>' + active.cols.map(c => '<td data-label="' + esc(c.label) + '" class="' + (c.num ? 'num' : '') + '">' + c.render(r) + '</td>').join('') + '</tr>'
    ).join('');
    body.innerHTML = '<div class="table-wrap"><table class="lp-responsive-table"><thead><tr>' + headHtml + '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div>';
  }

  // Wire delegated events for chart & table components
  document.addEventListener('click', (ev) => {
    const cm = ev.target.closest('[data-chart-mode]');
    if (cm) { state.chartMode = cm.dataset.chartMode; renderHistoryChart(); return; }
    const cr = ev.target.closest('[data-chart-range]');
    if (cr) { state.chartRange = cr.dataset.chartRange === 'all' ? 'all' : Number(cr.dataset.chartRange); renderHistoryChart(); return; }
    const cs = ev.target.closest('[data-chart-series]');
    if (cs) {
      const id = state.chartMode + ':' + cs.dataset.chartSeries;
      if (state.hiddenSeries.has(id)) state.hiddenSeries.delete(id);
      else state.hiddenSeries.add(id);
      renderHistoryChart();
      return;
    }
    const tm = ev.target.closest('[data-table-mode]');
    if (tm) {
      state.tableMode = tm.dataset.tableMode;
      state.tableSort = { key: '', dir: 'desc' };
      renderDataTable();
      return;
    }
    const th = ev.target.closest('th[data-sort-key]');
    if (th) {
      const k = th.dataset.sortKey;
      state.tableSort = state.tableSort.key === k
        ? { key: k, dir: state.tableSort.dir === 'asc' ? 'desc' : 'asc' }
        : { key: k, dir: 'desc' };
      renderDataTable();
    }
  });
  const searchEl = document.getElementById('table-search');
  if (searchEl) {
    searchEl.addEventListener('input', () => { state.tableQuery = searchEl.value; renderDataTable(); });
  }
  let resizeTimer = null;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(renderHistoryChart, 120); });

  const statusPill = document.getElementById('snapshot-status-pill');
  const updatedPill = document.getElementById('snapshot-updated-pill');
  const heroCard = document.getElementById('hero-card');

  Promise.allSettled([
    fetch('../../data/snapshot.json', { cache: 'no-cache' }).then(r => r.ok ? r.json() : null),
    fetch('../../data/delivery-health.json', { cache: 'no-cache' }).then(r => r.ok ? r.json() : null),
  ]).then(([snapRes, delivRes]) => {
    state.snap = snapRes.status === 'fulfilled' ? snapRes.value : null;
    state.deliv = delivRes.status === 'fulfilled' ? delivRes.value : null;

    if (!state.snap && !state.deliv) {
      if (statusPill) { statusPill.textContent = '仅静态数据模式（主快照未采集）'; statusPill.className = 'badge'; }
      if (updatedPill) updatedPill.textContent = '客观快照：尚未生成';
    } else {
      const dhStatus = state.deliv?.health_status;
      if (statusPill) {
        statusPill.textContent = dhStatus === 'breached' ? '已同步 · 需关注越线指标' : dhStatus === 'attention' ? '已同步 · 需关注' : '已同步实时看板快照';
        statusPill.className = 'badge ' + (dhStatus === 'breached' ? 'bad' : dhStatus === 'attention' ? 'warn' : 'good');
      }
      if (heroCard) {
        heroCard.classList.remove('health-info', 'health-warn', 'health-bad');
        if (dhStatus === 'breached') heroCard.classList.add('health-bad');
        else if (dhStatus === 'attention') heroCard.classList.add('health-warn');
      }
      if (updatedPill && state.snap?.generated_at) {
        updatedPill.textContent = '客观快照：' + String(state.snap.generated_at).slice(0, 19).replace('T', ' ') + ' UTC';
      }

      const iss = state.snap?.sections?.issues?.data;
      const prs = state.snap?.sections?.prs?.data;
      const ci = state.snap?.sections?.ci?.data;
      const dhVel = state.deliv?.velocity;
      const ciGate = state.deliv?.observability?.ci_gate;

      if (RUNTIME_KIND === 'ci') {
        const catalog = Array.isArray(ci?.catalog) ? ci.catalog : (Array.isArray(ci?.workflows) ? ci.workflows : null);
        if (catalog) setKpi('wf-active', fmtNum(catalog.filter(w => !w.state || w.state === 'active').length));
        const problems = Array.isArray(ci?.problems) ? ci.problems : (Array.isArray(ci?.alerts) ? ci.alerts : null);
        if (problems) setKpi('wf-alerts', fmtNum(problems.length), problems.length ? 'warn' : 'good');
        if (ci?.main?.success_rate != null) setKpi('ci-main-rate', fmtPct(ci.main.success_rate), ci.main.success_rate >= 80 ? 'good' : 'warn');
        if (ci?.pull_request?.success_rate != null) setKpi('ci-pr-rate', fmtPct(ci.pull_request.success_rate), ci.pull_request.success_rate >= 80 ? 'good' : 'warn');
        const passPct = ciGate?.first_pass_rate_pct ?? (typeof state.deliv?.observability?.ci?.first_pass_rate === 'number' ? state.deliv.observability.ci.first_pass_rate * 100 : null);
        if (passPct != null) setKpi('ci-pass', fmtPct(passPct), passPct >= 80 ? 'good' : 'warn');
      } else {
        const openIssues = iss?.open_count ?? state.snap?.sections?.issues?.summary?.open ?? state.snap?.overview?.open_issues;
        const openPrs = prs?.open_count ?? state.snap?.sections?.prs?.summary?.open ?? state.snap?.overview?.open_prs;
        if (openIssues != null) setKpi('open-issues', fmtNum(openIssues));
        if (openPrs != null) setKpi('open-prs', fmtNum(openPrs));
        const merged7d = dhVel?.merged_7d_count ?? state.deliv?.merged_count ?? state.deliv?.summary?.merged_count;
        if (merged7d != null) setKpi('merged-7d', fmtNum(merged7d));
        if (dhVel?.merge_time_p50_hours != null) setKpi('merge-p50', fmtHours(dhVel.merge_time_p50_hours));
        const passPct = ciGate?.first_pass_rate_pct ?? (typeof state.deliv?.observability?.ci?.first_pass_rate === 'number' ? state.deliv.observability.ci.first_pass_rate * 100 : null);
        if (passPct != null) setKpi('ci-pass', fmtPct(passPct), passPct >= 80 ? 'good' : 'warn');
      }
    }

    renderHistoryChart();
    renderDistributionBars();
    renderDataTable();
  }).catch(() => {
    if (statusPill) { statusPill.textContent = '静态预览模式'; statusPill.className = 'badge'; }
    renderHistoryChart();
    renderDistributionBars();
    renderDataTable();
  });
})();
\`;

await mkdir(OUT_DIR, { recursive: true });
await writeFile(join(OUT_DIR, 'styles.css'), STYLES, 'utf8');
await writeFile(join(OUT_DIR, 'data.json'), JSON.stringify(payload, null, 2), 'utf8');
await writeFile(join(OUT_DIR, 'app.js'), clientJs, 'utf8');
await writeFile(join(OUT_DIR, 'index.html'), html, 'utf8');
console.log('Built custom public board tab:', SLUG, 'files from $BOARD_DATA_DIR:', dataFiles.length);
`;
}

export async function createBoardExtensionFromTemplate(
  store: Store,
  boardDirectory: string,
  repositoryId: string,
  rawInput: unknown,
  actorId: string,
  options: { isSuperAdmin?: boolean } = {},
): Promise<{ extension: BoardExtensionDetailView; script: BoardScriptEntry; scripts_revision: number }> {
  const input = object(rawInput);
  fields(input, ['template_id', 'slug', 'title', 'enabled']);

  const templateId = typeof input.template_id === 'string' ? input.template_id.trim() : '';
  const template = BOARD_EDITOR_TEMPLATES.find(t => t.id === templateId);
  if (!template) {
    return fail(400, 'invalid_board_editor_template', 'template_id', {
      allowed: BOARD_EDITOR_TEMPLATES.map(t => t.id),
    });
  }

  const slug = validateBoardExtensionSlug(input.slug ?? template.default_slug, 'slug');
  const title = validateBoardExtensionTitle(input.title ?? template.default_title, 'title');
  const hasOrigin = Boolean(independentBoardOrigin(store));
  const enabled = input.enabled === undefined
    ? hasOrigin
    : (typeof input.enabled === 'boolean' ? input.enabled : fail(400, 'invalid_field', 'enabled'));
  if (enabled && !hasOrigin) {
    return fail(409, 'board_origin_required', 'enabled');
  }

  // Pre-check slug collision before writing script files to avoid orphan scripts.
  if (await getBoardExtensionRow(store, repositoryId, slug)) {
    return fail(409, 'board_extension_exists', 'slug');
  }

  const scriptPath = `${slug}/${template.script_filename}`;
  const scriptContent = buildStarterScriptSource(template.id, title, slug);
  const savedScript = await saveBoardScript(store, boardDirectory, repositoryId, {
    path: scriptPath,
    content: scriptContent,
    encoding: 'utf8',
    executable: true,
  }, actorId);

  const command = `node "$BOARD_SCRIPTS_DIR/${scriptPath}"`;
  const extension = await createBoardExtension(store, repositoryId, {
    slug,
    title,
    enabled,
    command,
    output_dir: null,
    routing_mode: 'static',
  }, actorId, { isSuperAdmin: options.isSuperAdmin });

  return {
    extension,
    script: savedScript.script,
    scripts_revision: boardScriptsRevision(store, repositoryId),
  };
}
