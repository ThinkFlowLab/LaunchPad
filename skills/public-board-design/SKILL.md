---
name: public-board-design
description: Design and refine LaunchPad custom static-site public board tabs (public_board_extensions) with clear information hierarchy, zero fake data, restrained metric emphasis, native AI refresh data rules, reusable responsive HTML/CSS patterns marked with data-board-block, and multi-resolution layout hygiene across 1440px, 1024px, 768px, and 390px viewports. Use whenever creating, reviewing, or editing a custom public board tab or responding to a selected-region edit request in the visual board editor.
---

# Public Board Content Design & Responsive HTML Layout

Use this skill alongside `public-board-customization` whenever helping an administrator design, critique, or refine a LaunchPad project's **custom static-site public board tab** (`public_board_extensions` built from `$BOARD_SCRIPTS_DIR` + `$BOARD_DATA_DIR`, hosted at `/boards/<owner>/<repo>/apps/<slug>/`), especially inside the visual public board editor (`#/projects/:id/board-editor?tab=<slug>`).

## Part A — Five Principles of Good Board Content & Information Design

1. **Clarify Theme, Audience, and Communication Goal First — Never Invent Fake Data**
   - Always establish **what this tab is about**, **who reads it**, and **what decision it supports** before writing HTML/CSS or build scripts.
   - **Zero fake data**: every KPI, chart, table, and insight must read real facts from `$BOARD_DATA_DIR`, the repository's live board snapshots (`../../data/snapshot.json`, `../../data/delivery-health.json`), or `$BOARD_REPO_DIR` build artifacts. When an external dataset or AI summary has not arrived yet, render an honest, informative empty state explaining what data source populates it—never fabricate placeholder numbers that look like real metrics.
   - Every section and card must earn its place. Remove redundant counters, decorative fillers, and unactionable noise.
2. **Restrained, Meaningful Emphasis on Key Metrics**
   - Reserve strong accent borders, highlight surfaces, and semantic tones (`good` / `warning` / `danger`) strictly for the few headline metrics, threshold breaches, or regressions that need immediate human attention.
   - Avoid uniform visual shouting—when every card is highlighted, nothing stands out.
3. **Clear Three-Layer Hierarchy, Readable Definitions, and Root-Cause Depth**
   - Organize top-to-bottom in three clean layers:
     1. **Overall Conclusion (Hero Summary)**: tab purpose, concise status verdict, time range, and separate timestamps for objective data vs AI analysis.
     2. **Key Metrics & Health (KPI Grid / Trend Chart / Health Matrix)**: each metric or chart **must** state its plain-language **definition (metric口径)** and **time range**.
     3. **Anomalies, Root Causes & Traceable Evidence (Incident List / AI Insight / Comparison Table)**: never stop at surface red/green labels ("failed")—explain **why** it happened, **impact scope**, **recommended next action**, and link directly to verifiable GitHub Issues, PRs, or Actions runs.
4. **Orchestrate AI Naturally via LaunchPad's Native Refresh Primitives**
   - Do not hardcode stale narrative copy inside build scripts. Read structured AI analysis from `$BOARD_DATA_DIR` (e.g., `$BOARD_DATA_DIR/ai-board/<slug>-summary.json`) during the deterministic static build, and configure refresh using LaunchPad's existing primitives:
     - **Scoped write rule (`public_board_task_data_rules`)**: non-empty `path_prefix` (e.g., `ai-board/<slug>/`), non-executable extensions (`.json`, `.md`, `.txt`), and `trigger_extensions: ["<slug>"]` so writing fresh analysis immediately triggers tab rebuild.
     - **Triggers**: bind existing `schedules` (Cron + timezone) or `project_event_triggers` (`workflow_run`, `workflow_job`, or `board_data.uploaded` on an input prefix distinct from the AI output prefix to prevent self-recursion) creating narrow `writes: ["board_data"]` tasks.
   - Maintain **fault isolation**: objective metrics and snapshots must keep building and rendering even when AI data is missing, stale, or failed; clearly show the AI output's `updated_at` timestamp separately from objective snapshot timestamps.
5. **Compose Clean, Reusable Semantic Blocks (`data-board-block`)**
   - Structure every custom static tab with predictable, addressable semantic blocks (`data-board-block="<stable-id>"` and optional `data-block-title="..."`) so the visual editor's click-to-select region picker can cleanly highlight and target individual sections, KPI cards, charts, tables, or insight panels.

## Part B — Multi-Resolution HTML & CSS Responsive Standards

Every custom static-site tab must render cleanly with **zero horizontal page overflow (`scrollWidth <= innerWidth`)**, **zero overlapping elements**, and **zero clipped headings or squeezed numbers** across four standard viewports:

| Viewport | Width | Layout Rules |
| --- | --- | --- |
| **Wide Desktop** | `>= 1440px` | Up to 3–4 columns in `.grid` (`repeat(4, minmax(0, 1fr))`); side-by-side `.split` (`60% / 40%` or `65% / 35%`); generous section breathing room (`20px–24px`). |
| **Standard Laptop** | `1024px – 1280px` | Cap dense KPI grids at 2–3 columns; collapse 4-column grids to 2 columns; stack wide `.split` panes containing dense tables or matrices. |
| **Tablet** | `768px` | Collapse 3–4 column grids to 2 columns (`repeat(2, minmax(0, 1fr))`); stack `.split` vertically into 1 column (`1fr`). |
| **Mobile** | `390px` | Single-column flow (`1fr`); interactive targets `>= 44px`; KPI values and status pills wrap gracefully (`overflow-wrap: anywhere`); compact padding (`12px–14px`). |

### Reusable Layout & Business Component HTML+CSS Patterns

Use semantic, zero-dependency HTML+CSS aligned **1:1 with the live single-repo public board design system** (`public-board/single-repo/static/style.css` — warm paper `#f9f9f7` page bg, `#fcfcfb` card surface, `#f3f2ee` muted surface, `#0b0b0b` ink, `#52514e` secondary ink, `#898781` muted ink, `#e1e0d9` grid hairlines, `rgba(11,11,11,0.10)` borders, dataviz palette `--s1: #2a78d6`, `--s2: #eb6834`, `--s3: #1baf7a`, `--s4: #eda100`, `--s5: #e87ba4`, `--s7: #4a3aa7`, `--s8: #e34948`, status colors `--good: #0ca30c` / `--good-text: #006300` / `--warning: #fab219` / `--critical: #d03b3b`, and `@media (prefers-color-scheme: dark)` dark mode `#0d0d0d` / `#1a1a19` / `#232322`; WCAG AA contrast `>= 4.5:1` for body text):

- **Health Overview Header (`data-board-block="hero-summary"`)**:
  ```html
  <section class="card health" data-board-block="hero-summary" data-block-title="Overview Summary">
    <div class="health-head">
      <div class="health-left">
        <h1>Tab Title</h1>
        <span class="badge good">Healthy</span>
      </div>
      <div class="health-meta">Snapshot: -- · Built: --</div>
    </div>
    <p class="subtitle">Audience, decision goal, and exact data scope.</p>
  </section>
  ```
- **Compact KPI Tile Row (`data-board-block="kpi-grid"`)**:
  ```css
  .tiles { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); }
  .tile { min-width: 0; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 10px 14px; }
  .tile .label { font-size: 12px; color: var(--ink-2); }
  .tile .value { font-size: 24px; font-weight: 650; font-variant-numeric: tabular-nums; }
  .tile .foot { font-size: 12px; color: var(--muted); }
  ```
- **Interactive SVG History Trend Chart (`data-board-block="history-trend-chart"`)**:
  - Match `.trend-card` + `.trend-svg` (`viewBox`, `width: 100%; height: auto; display: block;`): include range selector pills (`.seg`, e.g. `近 14 天` / `近 30 天` / `近 12 周`), series toggle pills, subtle dashed horizontal gridlines (`var(--grid)`), soft area fill + crisp 2px polyline + hover crosshair/tooltip (`.tooltip`), and a collapsible `<details>` raw data table for accessibility.
- **Horizontal Bar & Stacked Distribution Charts (`data-board-block="distribution-bars"`)**:
  - Use `.bars` (`display: grid; grid-template-columns: minmax(90px, 140px) minmax(0, 1fr) auto;`) and `.stack` (`height: 12px; border-radius: 6px; overflow: hidden;`) with wrapping `.legend` swatches using `--s1..--s8` / `--good` / `--warning` / `--critical`.
- **Interactive Searchable & Sortable Data Table (`data-board-block="data-inventory"`)**:
  - Include compact `.filters` (text search input + category/status `<select>` + live matched count), clickable `th.sortable` headers with `aria-sort`, and wrap `<table>` in `.table-wrap { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }` (with stacked card layout on `<= 560px`) so wide tables never push `document.documentElement.scrollWidth` past `innerWidth`.
- **Two-Column Detail Split (`data-board-block="analysis-split"`)**:
  ```css
  .grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); }
  .grid.wide { grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); }
  @media (max-width: 560px) { .grid, .grid.wide { grid-template-columns: 1fr; } }
  ```
- **Relative Assets & Live Snapshot Paths**:
  - Custom static-site tabs live at `/boards/<owner>/<repo>/apps/<slug>/` (and editor previews run at the identical two-segment depth `/boards/<owner>/<repo>/editor-preview/<token>/`).
  - Reference sibling outputs with relative paths (`./data.json`, `./app.css`) and read live built-in repository snapshots via `../../data/snapshot.json` and `../../data/delivery-health.json` (gracefully handling 404/offline states during initial `dry_run`).
- **Fail-Closed Security Hygiene**:
  - Never embed secrets, private keys, tokens, or cloud presigned URLs in scripts, HTML, CSS, or JSON outputs.
  - Escape all untrusted text via `textContent` or HTML entity escaping before injecting into DOM.

## Part C — Visual Board Editor Click-to-Select & Preview-Before-Apply Workflow

When working inside the logged-in public board visual editor (`#/projects/:id/board-editor?tab=<slug>`):

1. **Inspect `board_context` First**
   - `board_context` gives the active `project_id`, `extension_slug`, `extension_title`, `extension_revision`, `builtin_tab` (`overview` / `issues` / `prs` / `ci` when the user is previewing a live built-in tab), `scripts_revision`, `preview_source` (`published`, `dry_run`, or `builtin`), and—when the user clicked an element on the preview canvas—`selected_region` (`block_id`, `selector`, `tag`, `heading`, `breadcrumb`, `text_excerpt`, `html_snippet`).
   - When the user says "这里" ("here"), "这个卡片" ("this card"), or "这张图" ("this chart"), resolve the exact target using `selected_region.block_id`, `selected_region.heading`, `selected_region.breadcrumb`, and `selected_region.selector` instead of guessing.
2. **Read Persisted Tab & Scripts Before Proposing Changes**
   - Call `management_query` with `get_board_extension` (`slug: board_context.extension_slug`), `list_board_scripts`, and `read_board_script` on the relevant script files (plus `list_board_data` / `read_board_data` if data schema matters).
   - If the user is only asking for design advice or clarification, answer concisely around the selected region **without** proposing edits or calling write commands.
3. **Always Preview Edits via `preview_board_extension_change` — Never Mutate Directly During Visual Editing**
   - For concrete edit requests in the visual board editor, call `management_query` with `operation: "preview_board_extension_change"`, passing:
     - `slug`: target custom static-site tab slug;
     - `expected_revision`: current `extension_revision` (optimistic lock);
     - `expected_scripts_revision`: current `scripts_revision` (optimistic lock);
     - `summary`: concise Simplified Chinese summary of what changed and why;
     - `script_changes`: minimal array of `{ op: "upsert" | "delete", path, content?, encoding?, executable? }` scoped to the requested change (keep existing `data-board-block` attributes intact and preserve sibling blocks unless the user asked for a page-wide refactor);
     - `extension_patch` (optional): only when `title`, `command`, `output_dir`, `routing_mode`, or `enabled` also needs updating;
     - `run_dry_run: true` (default): runs an isolated in-memory `scriptOverrides` dry-run build so the left preview canvas immediately renders the real updated page alongside the unified file diff.
   - `preview_board_extension_change` performs **zero disk writes and zero database mutations**. Only a human administrator with `config.write` can click **确认保存** or **确认保存并发布** in the editor to apply the preview via optimistic lock.
   - If `preview_board_extension_change` reports `board_extension_revision_conflict`, `board_scripts_revision_conflict`, or `board_extension_not_found`, inform the user clearly that the tab or scripts changed on the server and ask them to refresh before re-previewing.
   - If `dry_run` fails or is rejected by fail-closed security scanning, inspect the returned `dry_run.error_code` / `dry_run.log_excerpt`, fix the script change, and re-run `preview_board_extension_change` until clean.
