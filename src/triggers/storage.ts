import type { Store } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import type { Json } from '../core/security.js';
import { oldSql } from '../db/old-sql.js';

// Workflow run metadata and the lookups that resolve a workflow_job webhook's workflow live in PostgreSQL (design/postgresql
// W12b): workflow_run_metadata, the schedule guard's dispatches and workflows, and the bot's workflow dispatches.

const WORKFLOW_RUN_METADATA_MAX_AGE_MS = 14 * 86_400_000;
const WORKFLOW_RUN_METADATA_MAX_ROWS_PER_REPO = 2000;
const WORKFLOW_RUN_METADATA_PRUNE_INTERVAL_MS = 10 * 60_000;
const lastWorkflowMetaPruneByRepo = new Map<string, number>();

export type WorkflowJobMetadataSource =
  | 'payload'
  | 'workflow_run_metadata'
  | 'schedule_guard_dispatch'
  | 'bot_workflow_dispatch'
  | 'schedule_guard_workflow_name'
  | 'workflow_run_name'
  | 'none';

export interface ResolvedWorkflowJobMetadata {
  workflow_path: string | null;
  workflow_name: string | null;
  display_title: string | null;
  trigger_event: string | null;
  pr_number: number | null;
  source: WorkflowJobMetadataSource;
}

function firstPullRequestNumber(raw: unknown): number | null {
  if (!Array.isArray(raw)) return null;
  for (const item of raw) {
    const n = Number((item as any)?.number);
    if (Number.isSafeInteger(n) && n >= 1) return n;
  }
  return null;
}

function cleanText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

/**
 * Records lightweight workflow_path / workflow_name / trigger_event metadata from any incoming
 * `workflow_run` webhook (`requested`, `in_progress`, `completed`) for later zero-API lookup
 * when `workflow_job` webhooks arrive (GitHub's `workflow_job` payload omits `workflow.path`).
 */
export async function recordWorkflowRunMetadata(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  nowMs = Date.now(),
  options: { skipPrune?: boolean; sql?: Queryable } = {},
): Promise<void> {
  if (event !== 'workflow_run') return;
  const p = payload as any;
  const run = p?.workflow_run;
  if (!run || typeof run !== 'object') return;
  const runId = Number(run.id);
  if (!Number.isSafeInteger(runId) || runId < 1) return;

  const wf = p?.workflow && typeof p.workflow === 'object' ? p.workflow : null;
  const wfPath = cleanText(wf?.path ?? run.path, 260);
  const wfName = cleanText(wf?.name ?? run.name, 200);
  const displayTitle = cleanText(run.display_title ?? run.name, 260);
  const triggerEvent = cleanText(run.event, 80)?.toLowerCase() ?? null;
  const headBranch = cleanText(run.head_branch, 200);
  const prNumber = firstPullRequestNumber(run.pull_requests);
  if (!wfPath && !wfName && !displayTitle && !triggerEvent && prNumber === null) return;

  // Run on the caller's transaction handle when supplied (e.g., Phase A fast-path inside `acceptWebhook`) so
  // fast-path writes stay atomic and never check out a second pooled connection while an outer transaction is open.
  const db = options.sql ?? store.pg.sql;
  await db`
    INSERT INTO workflow_run_metadata
      (repository_id, run_id, workflow_path, workflow_name, display_title, trigger_event, head_branch, pr_number, updated_at_ms)
    VALUES (${repositoryId}, ${runId}, ${wfPath}, ${wfName}, ${displayTitle}, ${triggerEvent}, ${headBranch}, ${prNumber}, ${nowMs})
    ON CONFLICT (repository_id, run_id) DO UPDATE SET
      workflow_path = COALESCE(excluded.workflow_path, workflow_run_metadata.workflow_path),
      workflow_name = COALESCE(excluded.workflow_name, workflow_run_metadata.workflow_name),
      display_title = COALESCE(excluded.display_title, workflow_run_metadata.display_title),
      trigger_event = COALESCE(excluded.trigger_event, workflow_run_metadata.trigger_event),
      head_branch = COALESCE(excluded.head_branch, workflow_run_metadata.head_branch),
      pr_number = COALESCE(excluded.pr_number, workflow_run_metadata.pr_number),
      updated_at_ms = excluded.updated_at_ms
    WHERE workflow_run_metadata.workflow_path IS DISTINCT FROM COALESCE(excluded.workflow_path, workflow_run_metadata.workflow_path)
       OR workflow_run_metadata.workflow_name IS DISTINCT FROM COALESCE(excluded.workflow_name, workflow_run_metadata.workflow_name)
       OR workflow_run_metadata.display_title IS DISTINCT FROM COALESCE(excluded.display_title, workflow_run_metadata.display_title)
       OR workflow_run_metadata.trigger_event IS DISTINCT FROM COALESCE(excluded.trigger_event, workflow_run_metadata.trigger_event)
       OR workflow_run_metadata.head_branch IS DISTINCT FROM COALESCE(excluded.head_branch, workflow_run_metadata.head_branch)
       OR workflow_run_metadata.pr_number IS DISTINCT FROM COALESCE(excluded.pr_number, workflow_run_metadata.pr_number)
       OR excluded.updated_at_ms - workflow_run_metadata.updated_at_ms > 3600000
  `;

  if (options.skipPrune) return;

  // Bounded retention: opportunistically prune expired rows at most once every 10 minutes per repository
  // (matching commit_checks) to avoid an extra DELETE round-trip on every workflow_run delivery.
  const lastPruneAt = lastWorkflowMetaPruneByRepo.get(repositoryId) ?? 0;
  if (nowMs - lastPruneAt >= WORKFLOW_RUN_METADATA_PRUNE_INTERVAL_MS) {
    if (lastWorkflowMetaPruneByRepo.size > 2000) lastWorkflowMetaPruneByRepo.clear();
    lastWorkflowMetaPruneByRepo.set(repositoryId, nowMs);
    await db`DELETE FROM workflow_run_metadata WHERE repository_id = ${repositoryId} AND updated_at_ms < ${nowMs - WORKFLOW_RUN_METADATA_MAX_AGE_MS}`;
  }
  if (runId % 50 === 0) {
    await db`
      DELETE FROM workflow_run_metadata
       WHERE repository_id = ${repositoryId}
         AND run_id NOT IN (
           SELECT run_id FROM workflow_run_metadata
            WHERE repository_id = ${repositoryId}
            ORDER BY updated_at_ms DESC, run_id DESC
            LIMIT ${WORKFLOW_RUN_METADATA_MAX_ROWS_PER_REPO}
         )
    `;
  }
}

/**
 * Resolves `workflow_path`, `workflow_name`, and `trigger_event` for a `workflow_job` webhook
 * payload using local control-plane tables (zero outbound GitHub API calls).
 */
export async function resolveWorkflowJobMetadata(
  store: Store,
  repositoryId: string,
  payload: Json,
): Promise<ResolvedWorkflowJobMetadata> {
  const p = payload as any;
  const job = p?.workflow_job && typeof p.workflow_job === 'object' ? p.workflow_job : null;
  const wf = p?.workflow && typeof p.workflow === 'object' ? p.workflow : null;

  let wfPath = cleanText(wf?.path, 260);
  let wfName = cleanText(job?.workflow_name ?? wf?.name, 200);
  let displayTitle: string | null = null;
  let triggerEvent: string | null = null;
  let prNumber: number | null = null;
  let source: WorkflowJobMetadataSource = wfPath ? 'payload' : 'none';

  const runIdRaw = job?.run_id;
  const runId = Number.isSafeInteger(Number(runIdRaw)) && Number(runIdRaw) > 0 ? Number(runIdRaw) : null;

  const db = oldSql(store.pg);
  if (runId !== null) {
    const row = await db.get(
      'SELECT workflow_path, workflow_name, display_title, trigger_event, pr_number FROM workflow_run_metadata WHERE repository_id=? AND run_id=?',
      repositoryId,
      runId,
    );
    if (row) {
      if (!wfPath && typeof row.workflow_path === 'string' && row.workflow_path.trim()) {
        wfPath = row.workflow_path.trim();
        source = 'workflow_run_metadata';
      }
      if (!wfName && typeof row.workflow_name === 'string' && row.workflow_name.trim()) {
        wfName = row.workflow_name.trim();
      }
      if (typeof row.display_title === 'string' && row.display_title.trim()) {
        displayTitle = row.display_title.trim();
      }
      if (typeof row.trigger_event === 'string' && row.trigger_event.trim()) {
        triggerEvent = row.trigger_event.trim().toLowerCase();
      }
      const savedPr = Number(row.pr_number);
      if (Number.isSafeInteger(savedPr) && savedPr >= 1) {
        prNumber = savedPr;
      }
    }
    if (!wfPath) {
      // SQLite sorted a dispatch without a time last; PostgreSQL needs telling.
      const row = await db.get(
        `SELECT workflow_path FROM actions_schedule_guard_dispatches
          WHERE repository_id=? AND dispatch_run_id=?
          ORDER BY dispatched_at_ms DESC NULLS LAST LIMIT 1`,
        repositoryId,
        runId,
      );
      if (row && typeof row.workflow_path === 'string' && row.workflow_path.trim()) {
        wfPath = row.workflow_path.trim();
        source = 'schedule_guard_dispatch';
        if (!triggerEvent) triggerEvent = 'workflow_dispatch';
      }
    }
    if (!wfPath) {
      const row = await db.get(
        `SELECT workflow FROM bot_workflow_dispatches
          WHERE repository_id=? AND run_id=?
          ORDER BY dispatched_at_ms DESC LIMIT 1`,
        repositoryId,
        runId,
      );
      const rawWf = row && typeof row.workflow === 'string' ? row.workflow.trim() : '';
      if (rawWf && /\.ya?ml$/i.test(rawWf)) {
        wfPath = rawWf.includes('/') ? rawWf : `.github/workflows/${rawWf}`;
        source = 'bot_workflow_dispatch';
        if (!triggerEvent) triggerEvent = 'workflow_dispatch';
      }
    }
  }

  // Fallback for out-of-order workflow_job webhooks arriving before workflow_run.requested:
  // resolve by workflow_name ONLY when the union of known workflow paths in this repo is unambiguous.
  if (!wfPath && wfName) {
    const candidatePaths = new Set<string>();
    let matchedGuard = false;
    const matches = await db.all(
      `SELECT DISTINCT workflow_path FROM actions_schedule_guard_workflows
        WHERE repository_id=? AND lower(workflow_name)=lower(?)
        LIMIT 2`,
      repositoryId,
      wfName,
    );
    for (const m of matches) {
      if (typeof m?.workflow_path === 'string' && m.workflow_path.trim()) {
        candidatePaths.add(m.workflow_path.trim());
        matchedGuard = true;
      }
    }
    if (candidatePaths.size < 2) {
      const matches = await db.all(
        `SELECT DISTINCT workflow_path FROM workflow_run_metadata
          WHERE repository_id=? AND lower(workflow_name)=lower(?) AND workflow_path IS NOT NULL
          LIMIT 2`,
        repositoryId,
        wfName,
      );
      for (const m of matches) {
        if (typeof m?.workflow_path === 'string' && m.workflow_path.trim()) {
          candidatePaths.add(m.workflow_path.trim());
        }
      }
    }
    if (candidatePaths.size === 1) {
      wfPath = [...candidatePaths][0]!;
      source = matchedGuard ? 'schedule_guard_workflow_name' : 'workflow_run_name';
    }
  }

  return { workflow_path: wfPath, workflow_name: wfName, display_title: displayTitle, trigger_event: triggerEvent, pr_number: prNumber, source };
}
