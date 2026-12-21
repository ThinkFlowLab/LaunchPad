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
    description: '三层信息结构（结论头卡 → 关键指标网格 → AI 归因与数据文件清单），实时读取看板快照与 $BOARD_DATA_DIR 真实文件，绝不填充假数据，适配 390/768/1024/1440px。',
    default_slug: 'custom-overview',
    default_title: '交付总览',
    script_filename: 'build.mjs',
  },
  {
    id: 'ci-quality-report',
    name: 'CI 与测试质量报告',
    description: '聚焦主干工作流与测试质量数据，读取内置 CI 快照与 $BOARD_DATA_DIR 中的 OIDC / AI 分析报告，含语义块标记与移动端卡片表格。',
    default_slug: 'quality-report',
    default_title: '质量报告',
    script_filename: 'build.mjs',
  },
  {
    id: 'blank-responsive',
    name: '响应式空白起手页',
    description: '遵循 LaunchPad 设计令牌与 390/768/1024/1440px 多端规范的精简骨架，预置 data-board-block 语义区块与 $BOARD_DATA_DIR 读取示例。',
    default_slug: 'custom-board',
    default_title: '自定义看板',
    script_filename: 'build.mjs',
  },
] as const;

const SHARED_CSS = `
:root {
  --bg: #f6f8fb;
  --surface: #ffffff;
  --surface-alt: #f1f5f9;
  --text: #0f172a;
  --text-muted: #475569;
  --border: #d8e1ec;
  --brand: #2563eb;
  --brand-weak: #eff6ff;
  --success: #15803d;
  --success-bg: #f0fdf4;
  --warning: #b45309;
  --warning-bg: #fffbeb;
  --danger: #b91c1c;
  --danger-bg: #fef2f2;
  --radius: 12px;
  --radius-sm: 8px;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif; line-height: 1.55; }
.lp-page { max-width: 1360px; margin: 0 auto; padding: 20px; display: flex; flex-direction: column; gap: 20px; }
.lp-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 20px; min-width: 0; }
.lp-hero { border-left: 4px solid var(--brand); display: flex; flex-direction: column; gap: 10px; }
.lp-hero-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
.lp-hero h1 { margin: 0; font-size: clamp(1.2rem, 2.2vw, 1.6rem); line-height: 1.25; }
.lp-sub { margin: 0; color: var(--text-muted); font-size: 0.94rem; }
.lp-meta-row { display: flex; flex-wrap: wrap; gap: 8px; padding-top: 8px; border-top: 1px solid var(--border); }
.lp-pill { display: inline-flex; align-items: center; padding: 2px 10px; border-radius: 999px; font-size: 0.78rem; font-weight: 600; background: var(--surface-alt); border: 1px solid var(--border); color: var(--text-muted); }
.lp-pill.good { background: var(--success-bg); border-color: var(--success); color: var(--success); }
.lp-pill.warn { background: var(--warning-bg); border-color: var(--warning); color: var(--warning); }
.lp-pill.danger { background: var(--danger-bg); border-color: var(--danger); color: var(--danger); }
.lp-pill.info { background: var(--brand-weak); border-color: var(--brand); color: var(--brand); }
.lp-section-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 14px; }
.lp-section-head h2 { margin: 0; font-size: 1.08rem; }
.lp-section-head p { margin: 0; font-size: 0.84rem; color: var(--text-muted); }
.lp-grid { display: grid; gap: 14px; grid-template-columns: repeat(4, minmax(0, 1fr)); }
.lp-grid-2 { display: grid; gap: 16px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.lp-kpi { display: flex; flex-direction: column; gap: 6px; padding: 16px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); min-width: 0; }
.lp-kpi-label { font-size: 0.85rem; font-weight: 600; color: var(--text-muted); }
.lp-kpi-value { font-size: 1.75rem; font-weight: 700; line-height: 1.15; letter-spacing: -0.02em; overflow-wrap: anywhere; }
.lp-kpi-def { margin: 0; font-size: 0.78rem; color: var(--text-muted); }
.lp-empty { padding: 18px; border-radius: var(--radius-sm); background: var(--surface-alt); border: 1px dashed var(--border); color: var(--text-muted); font-size: 0.9rem; }
.lp-insight-list { display: flex; flex-direction: column; gap: 12px; }
.lp-insight-item { padding: 14px 16px; border-radius: var(--radius-sm); background: var(--surface-alt); border: 1px solid var(--border); }
.lp-insight-item h3 { margin: 0 0 6px; font-size: 0.96rem; overflow-wrap: anywhere; }
.lp-insight-item pre { margin: 6px 0 0; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.82rem; color: var(--text); }
.lp-table-wrap { width: 100%; overflow-x: auto; }
.lp-table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
.lp-table th, .lp-table td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--border); vertical-align: top; }
.lp-table thead th { background: var(--surface-alt); color: var(--text-muted); font-weight: 600; white-space: nowrap; }
.lp-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.82rem; overflow-wrap: anywhere; }
@media (max-width: 1024px) {
  .lp-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 768px) {
  .lp-page { padding: 14px; gap: 14px; }
  .lp-grid-2 { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 520px) {
  .lp-page { padding: 12px; gap: 12px; }
  .lp-card { padding: 14px; }
  .lp-grid { grid-template-columns: minmax(0, 1fr); }
  .lp-table thead { display: none; }
  .lp-table tbody tr { display: flex; flex-direction: column; gap: 6px; padding: 12px; border: 1px solid var(--border); border-radius: var(--radius-sm); margin-bottom: 10px; background: var(--surface); }
  .lp-table tbody td { display: flex; justify-content: space-between; gap: 12px; padding: 2px 0; border: 0; text-align: right; }
  .lp-table tbody td::before { content: attr(data-label); color: var(--text-muted); font-weight: 600; text-align: left; flex-shrink: 0; }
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
        subtitle: '读取本仓公开看板 CI 快照与 $BOARD_DATA_DIR 中的 OIDC / AI 诊断数据；未采集项如实显示“暂无数据”。',
        kpiSpecs: [
          { id: 'wf-active', label: '活跃工作流数', def: '来源：内置看板快照 sections.ci.data.catalog（活跃态）' },
          { id: 'wf-alerts', label: 'CI 告警数', def: '来源：内置看板快照 sections.ci.data.alerts' },
          { id: 'ci-pass', label: '门禁首次通过率', def: '来源：内置看板快照 delivery-health.json（近 7 天）' },
          { id: 'data-files', label: '$BOARD_DATA_DIR 报告数', def: '来源：本次构建实际扫描到的看板数据文件数' },
        ],
        runtimeKind: 'ci',
      }
    : templateId === 'blank-responsive'
      ? {
          subtitle: '已按 LaunchPad 多端响应式规范（390/768/1024/1440px）与语义区块标记初始化，可通过右侧助手直接点选修改。',
          kpiSpecs: [
            { id: 'open-issues', label: '开放 Issue', def: '来源：内置看板快照 snapshot.json（实时读取）' },
            { id: 'open-prs', label: '开放 PR', def: '来源：内置看板快照 snapshot.json（实时读取）' },
            { id: 'data-files', label: '看板数据文件', def: '来源：$BOARD_DATA_DIR 实际文件数' },
            { id: 'build-mode', label: '构建模式', def: '来源：本次构建环境 BOARD_RUN_MODE' },
          ],
          runtimeKind: 'blank',
        }
      : {
          subtitle: '聚焦交付效率、质量健康与 AI 归因分析；全部数值来自真实看板快照与 $BOARD_DATA_DIR 数据文件，不填充示例假数据。',
          kpiSpecs: [
            { id: 'open-issues', label: '开放 Issue', def: '口径：内置看板快照当前开放 Issue 总数' },
            { id: 'open-prs', label: '开放 PR', def: '口径：内置看板快照当前开放 PR 总数' },
            { id: 'merged-7d', label: '近 7 天默认分支合入', def: '口径：delivery-health.json 近 7 天合入 PR 数' },
            { id: 'data-files', label: '已接入数据文件', def: '口径：$BOARD_DATA_DIR 当前真实数据文件总数' },
          ],
          runtimeKind: 'delivery',
        };

  return `#!/usr/bin/env node
// LaunchPad Custom Public Board Starter Script (${templateId})
// Zero external dependencies. Reads real $BOARD_DATA_DIR files at build time and live built-in board
// snapshots (../../data/snapshot.json & ../../data/delivery-health.json) in the browser. Never fabricates data.
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { extname, join, posix } from 'node:path';

const OUT_DIR = process.env.BOARD_OUT_DIR || './out';
const DATA_DIR = process.env.BOARD_DATA_DIR || '';
const REPO = process.env.BOARD_REPO || 'repository';
const SLUG = process.env.BOARD_EXT_SLUG || ${safeSlug};
const RUN_MODE = process.env.BOARD_RUN_MODE || 'dry_run';
const PAGE_TITLE = ${safeTitle};
const SUBTITLE = ${JSON.stringify(pageConfig.subtitle)};
const RUNTIME_KIND = ${JSON.stringify(pageConfig.runtimeKind)};
const KPI_SPECS = ${JSON.stringify(pageConfig.kpiSpecs)};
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
          ext,
          excerpt,
          summary: parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)
            ? (parsedJson.summary || parsedJson.headline || parsedJson.conclusion || null)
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

const kpiCardsHtml = KPI_SPECS.map(spec => {
  const initialVal = spec.id === 'data-files'
    ? String(dataFiles.length)
    : spec.id === 'build-mode'
      ? RUN_MODE
      : '—';
  return '<article class="lp-kpi" data-board-block="kpi-' + escHtml(spec.id) + '">'
    + '<span class="lp-kpi-label">' + escHtml(spec.label) + '</span>'
    + '<strong class="lp-kpi-value" data-kpi-value="' + escHtml(spec.id) + '">' + escHtml(initialVal) + '</strong>'
    + '<p class="lp-kpi-def">' + escHtml(spec.def) + '</p>'
    + '</article>';
}).join('');

const insightItemsHtml = dataFiles.length
  ? dataFiles.slice(0, 12).map((file, idx) => {
      const body = file.summary
        ? '<p>' + escHtml(file.summary) + '</p>'
        : (file.excerpt ? '<pre>' + escHtml(file.excerpt) + '</pre>' : '<p class="lp-sub">二进制或空文件（' + file.bytes + ' B）</p>');
      return '<article class="lp-insight-item" data-board-block="data-item-' + idx + '">'
        + '<h3>' + escHtml(file.path) + '</h3>'
        + '<div class="lp-sub">大小：' + file.bytes + ' B · 更新时间：' + escHtml(file.updated_at.slice(0, 19).replace('T', ' ')) + ' UTC</div>'
        + body
        + '</article>';
    }).join('')
  : '<div class="lp-empty">当前 $BOARD_DATA_DIR 暂无数据文件。可在编辑器右上角点击「AI 刷新配置」绑定 AI 数据回写规则，或在项目看板设置中配置 GitHub Actions OIDC 数据上传后自动刷新。</div>';

const tableRowsHtml = dataFiles.length
  ? dataFiles.map(file =>
      '<tr>'
      + '<td data-label="文件路径" class="lp-mono">' + escHtml(file.path) + '</td>'
      + '<td data-label="大小">' + file.bytes + ' B</td>'
      + '<td data-label="更新时间">' + escHtml(file.updated_at.slice(0, 19).replace('T', ' ')) + ' UTC</td>'
      + '</tr>'
    ).join('')
  : '';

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
    <header class="lp-card lp-hero" data-board-block="hero-summary" data-block-title="\${escHtml(PAGE_TITLE)}">
      <div class="lp-hero-top">
        <h1>\${escHtml(PAGE_TITLE)}</h1>
        <span class="lp-pill info" id="snapshot-status-pill">正在同步看板快照…</span>
      </div>
      <p class="lp-sub">\${escHtml(SUBTITLE)}</p>
      <div class="lp-meta-row">
        <span class="lp-pill">仓库：\${escHtml(REPO)}</span>
        <span class="lp-pill">标签：\${escHtml(SLUG)}</span>
        <span class="lp-pill">构建时间：\${escHtml(builtAt.slice(0, 19).replace('T', ' '))} UTC</span>
        <span class="lp-pill" id="snapshot-updated-pill">客观快照：待读取</span>
      </div>
    </header>

    <section class="lp-card" data-board-block="kpi-grid" data-block-title="关键客观指标">
      <div class="lp-section-head">
        <h2>关键客观指标</h2>
        <p>所有指标均附统计口径；暂无采集数据时显示“—”</p>
      </div>
      <div class="lp-grid">\${kpiCardsHtml}</div>
    </section>

    <section class="lp-card" data-board-block="ai-insights" data-block-title="AI 洞察与数据报告">
      <div class="lp-section-head">
        <h2>AI 洞察与看板数据（$BOARD_DATA_DIR）</h2>
        <p>实时展示由 AI 刷新任务或 GitHub Actions OIDC 写入的数据文件</p>
      </div>
      <div class="lp-insight-list">\${insightItemsHtml}</div>
    </section>

    <section class="lp-card" data-board-block="data-inventory" data-block-title="数据文件清单">
      <div class="lp-section-head">
        <h2>数据文件清单</h2>
        <p>共 \${dataFiles.length} 个文件</p>
      </div>
      \${dataFiles.length
        ? '<div class="lp-table-wrap"><table class="lp-table"><thead><tr><th>文件路径</th><th>大小</th><th>更新时间</th></tr></thead><tbody>' + tableRowsHtml + '</tbody></table></div>'
        : '<div class="lp-empty">暂无已接入的 $BOARD_DATA_DIR 文件。</div>'}
    </section>
  </main>
  <script src="./app.js" defer></script>
</body>
</html>
\`;

const clientJs = \`(() => {
  'use strict';
  const kind = \${JSON.stringify(RUNTIME_KIND)};
  const setKpi = (id, val) => {
    const el = document.querySelector('[data-kpi-value="' + id + '"]');
    if (el) el.textContent = val == null || val === '' ? '—' : String(val);
  };
  const statusPill = document.getElementById('snapshot-status-pill');
  const updatedPill = document.getElementById('snapshot-updated-pill');

  Promise.allSettled([
    fetch('../../data/snapshot.json', { cache: 'no-cache' }).then(r => r.ok ? r.json() : null),
    fetch('../../data/delivery-health.json', { cache: 'no-cache' }).then(r => r.ok ? r.json() : null),
  ]).then(([snapRes, delivRes]) => {
    const snap = snapRes.status === 'fulfilled' ? snapRes.value : null;
    const deliv = delivRes.status === 'fulfilled' ? delivRes.value : null;

    if (!snap && !deliv) {
      if (statusPill) { statusPill.textContent = '仅静态数据模式（主快照未采集）'; statusPill.className = 'lp-pill'; }
      if (updatedPill) updatedPill.textContent = '客观快照：尚未生成';
      return;
    }
    if (statusPill) { statusPill.textContent = '已同步实时看板快照'; statusPill.className = 'lp-pill good'; }
    if (updatedPill && snap?.generated_at) {
      updatedPill.textContent = '客观快照：' + String(snap.generated_at).slice(0, 19).replace('T', ' ') + ' UTC';
    }

    if (kind === 'ci') {
      const catalog = Array.isArray(snap?.sections?.ci?.data?.catalog) ? snap.sections.ci.data.catalog : null;
      const alerts = Array.isArray(snap?.sections?.ci?.data?.alerts) ? snap.sections.ci.data.alerts : null;
      if (catalog) setKpi('wf-active', catalog.filter(w => w.state === 'active').length);
      if (alerts) setKpi('wf-alerts', alerts.length);
      const passRate = deliv?.observability?.ci?.first_pass_rate;
      if (typeof passRate === 'number') setKpi('ci-pass', (passRate * 100).toFixed(1) + '%');
    } else {
      const openIssues = snap?.sections?.issues?.summary?.open ?? snap?.overview?.open_issues;
      const openPrs = snap?.sections?.prs?.summary?.open ?? snap?.overview?.open_prs;
      if (openIssues != null) setKpi('open-issues', openIssues);
      if (openPrs != null) setKpi('open-prs', openPrs);
      const merged7d = deliv?.merged_count ?? deliv?.summary?.merged_count;
      if (merged7d != null) setKpi('merged-7d', merged7d);
    }
  }).catch(() => {
    if (statusPill) { statusPill.textContent = '静态预览模式'; statusPill.className = 'lp-pill'; }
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
