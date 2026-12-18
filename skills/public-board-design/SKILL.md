---
name: public-board-design
description: Design and refine LaunchPad managed public boards with clear information hierarchy, restrained metric emphasis, AI-powered root-cause refresh steps, built-in responsive layout & business components, and multi-resolution HTML layout hygiene across 1440px, 1024px, 768px, and 390px viewports. Use whenever creating, reviewing, or editing a project's structured public board or responding to a selected-block edit request in the board editor.
---

# Public Board Content Design & Responsive HTML Layout

Use this skill whenever helping an administrator design a new LaunchPad managed public board, critique an existing board, or modify a specific selected block via the side-by-side board editor.

## Part A — Five Principles of Good Board Content & Information Design

1. **Clarify Theme, Audience, and Communication Goal First**
   - Always establish **what this board is about**, **who reads it** (`audience`), and **what core conclusion or decision it supports** (`objective`) before adding components.
   - Every section and card must earn its place. Remove redundant counters, decorative fillers, and unactionable noise.
2. **Restrained, Meaningful Emphasis on Key Metrics**
   - Reserve `emphasis: "highlight"` and strong semantic tones (`warning`, `danger`, `good`) strictly for the few metrics, threshold breaches, or status regressions that deserve immediate human attention.
   - Avoid uniform visual shouting — when everything is highlighted, nothing stands out.
3. **Clear Hierarchy, Readable Definitions, and Root-Cause Depth**
   - Organize top-to-bottom in three clean layers:
     1. **Overall Conclusion (`hero_summary`)**: board purpose, one-sentence verdict, health badge, audience, time range, and separate timestamps for objective data vs AI analysis.
     2. **Key Metrics & Health (`kpi_card`, `trend_chart`, `health_matrix`)**: each KPI or chart **must** state its plain-language **definition (`definition`, metric口径)** and **time range (`time_range`)**.
     3. **Anomalies, Root Causes & Traceable Evidence (`incident_list`, `ai_insight_card`, `comparison_table`)**: never stop at surface red/green labels ("failed") — explain **why** it failed, **impact scope**, **recommended next action**, and link directly to verifiable GitHub Issues, PRs, or Actions runs.
4. **Orchestrate AI Naturally as an Explicit Refresh Step**
   - Do not hardcode stale narrative copy that drifts out of date. Configure explicit **`ai_steps`** inside the board definition specifying just three things:
     1. **What to do (`prompt`)**: clear natural-language analysis guidance (avoid rigid expression engines or brittle hard rules).
     2. **What to update (`target_block_ids`)**: the specific `ai_insight_card` / `hero_summary` or data-bound blocks refreshed by the step.
     3. **Where to write (`output_path`)**: a non-empty subdirectory path inside `$BOARD_DATA_DIR` (e.g., `ai-board/nightly-diagnosis.json`, `.json`/`.md`/`.txt` only).
   - Bind triggers smoothly to existing LaunchPad primitives: `schedule` (Cron + timezone), `workflow_run` / `workflow_job` completion, `board_data.uploaded` (external OIDC data prefix distinct from `output_path` to prevent self-recursion), or `manual`.
   - Maintain **fault isolation**: objective metrics must continue rendering normally even when an AI step is queued, rate-limited, or failed; the AI block preserves its last-good output and clearly labels its refresh status and timestamp.
5. **Prefer Built-in Layout & Business Components Over Hand-Coded HTML**
   - Compose boards from the **8 built-in layout primitives** and **7 recommended business widgets** instead of writing custom HTML/CSS/JS from scratch:
     - **Layout Primitives**: `section`, `responsive_grid` (1–4 cols with auto wrap), `split` (wide side-by-side, narrow stacked), `stack` (vertical/horizontal), `card`, `collapsible`, `tabs`, `callout`.
     - **Recommended Business Widgets**: `hero_summary`, `kpi_card`, `trend_chart` (`line` / `bar`), `health_matrix`, `incident_list`, `ai_insight_card`, `comparison_table`.

## Part B — Basic HTML & Multi-Resolution Responsive Layout Standards

Every board layout must render cleanly with **zero horizontal page overflow (`scrollWidth <= innerWidth`)**, **zero overlapping elements**, and **zero clipped headings or squeezed numbers** across four standard viewports:

| Viewport | Width | Layout Rules |
| --- | --- | --- |
| **Wide Desktop** | `>= 1440px` | Up to 3–4 columns in `responsive_grid`; side-by-side `split` (`60-40`, `65-35`, `70-30`, `50-50`); generous section breathing room (`20px–24px`). |
| **Standard Laptop** | `1024px – 1280px` | Cap dense KPI grids at 2–3 columns; collapse 4-column grids to 2 columns; use `stack_below: "lg"` on `split` panes containing wide tables or matrices. |
| **Tablet** | `768px` | Collapse 3–4 column grids to 2 columns (`tablet_columns: 2` or `1` for wide cards); stack `split` vertically into single column. |
| **Mobile** | `390px` | Single-column flow (`1fr`); touch targets `>= 44px`; KPI values and badges wrap gracefully; compact card padding (`12px`). |

### Overflow, Typography & Token Guardrails

- **Wide Tables & Health Matrices**: Never let tables widen the viewport. Use `comparison_table` with `mobile_mode: "cards"` (key-value stacking on `<= 520px`) or `mobile_mode: "scroll"` (horizontally scrollable container inside the card). Keep `health_matrix` column names short and scannable.
- **Responsive Charts**: Use `trend_chart` with concise x-axis labels, clear `y_unit`, optional `threshold_value` + `threshold_label` reference line, and wrapping legends so labels never collide at `390px`.
- **Unified Design Tokens & Contrast**: Align colors, borders, radii, spacing, and typography strictly with LaunchPad's shared design tokens in `static/shell.css` (`--color-surface`, `--color-bg`, `--color-text`, `--color-text-muted`, `--color-brand`, `--color-success`, `--color-warning`, `--color-danger`, `--color-border`). Keep text contrast at WCAG AA (`>= 4.5:1` for body text, `>= 3:1` for large headings/badges).
- **Zero Untrusted Scripts & Fail-Closed Data**: Managed boards render deterministically without arbitrary user scripts. Never embed secrets, private keys, tokens, or cloud presigned URLs in block content, links, or AI step outputs.

## Part C — Board Editor Block-Selection & Preview-Before-Apply Workflow

When working inside the logged-in public board editor (side-by-side canvas + assistant):

1. **Inspect `board_context` First**:
   - If the user selected a block on the canvas, `board_context.selected_block` gives its exact `id`, `type`, `title`, `breadcrumb`, and visible `summary`.
   - When the user says "这里" ("here") or "这张图" ("this chart") without naming it—even when two similar charts exist—identify the exact selected block by `breadcrumb` and `title` and answer specifically about it.
2. **Read Persisted Board State Before Proposing Changes**:
   - Call `management_query` with `operation: "get_managed_board"` to inspect the latest `draft`, `draft_revision`, `block_index`, and `ai_steps`.
   - If the user is only asking for advice or their intent is ambiguous, answer concisely around the selected block and ask clarifying questions **without** calling any mutating tool.
3. **Always Preview Patches — Never Mutate Silently**:
   - When the user requests a concrete change, call `management_query` with `operation: "preview_managed_board_patch"`, passing:
     - `base_revision`: current `draft_revision` from `get_managed_board`;
     - `target_block_id`: `board_context.selected_block.id` whenever the request targets the selected block (the control plane enforces that sibling blocks remain untouched); omit `target_block_id` only for explicit page-wide layout/meta requests;
     - `operations`: minimal incremental operations (`update_block`, `insert_block`, `remove_block`, `move_block`, `update_board_meta`, `upsert_ai_step`, `remove_ai_step`);
     - `summary`: short Simplified Chinese summary of what will change.
   - `preview_managed_board_patch` writes **nothing** to storage; it overlays a live diff on the left canvas so an administrator with `config.write` can review and click confirm before applying.
   - If `preview_managed_board_patch` returns `board_revision_conflict` or `target_block_not_found`, inform the user clearly that the board changed or the selected block was removed, and ask them to refresh or re-select instead of applying stale edits.
