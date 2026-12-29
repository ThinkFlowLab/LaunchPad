import type { Row, Store } from '../storage/database.js';
import { oldSql } from '../db/old-sql.js';
import { authorize, type ActorContext } from '../identity/authorization.js';
import { fail, randomId, type Json } from '../core/security.js';
import {
  AUTOMATION_SCRIPT_LIMITS,
  computeScriptDigest,
  dryRunAutomationScript,
  fromChannelEventItem,
  fromProjectTriggerFacts,
  resolveCanonicalEventType,
  runAutomationScript,
  validateAutomationScript,
  type AutomationScriptHostHandlers,
  type AutomationScriptHostResponse,
  type AutomationScriptPlannedWrite,
  type AutomationScriptRuleContext,
  type CanonicalEventEnvelope,
} from '../events/index.js';
import {
  formatPermissionGrantDisplay,
  permissionGrantFromWrites,
  type GithubPermissionGrant,
  type PermissionGrantDisplay,
} from '../projects/permission-grant.js';
import { projectCeiling } from '../projects/ceiling.js';
import { autoMergePolicy } from '../github/merge-policy.js';
import { readPolicy } from '../projects/repo/configuration.js';
import type { PublicBoards } from '../public-board/service.js';
import { matchesBranchPattern, matchesWorkflowPattern } from '../public-board/extension-triggers.js';
import { insertTaskLog, logContent, taskInput } from '../storage/payloads.js';
import { readRepository } from '../tasks/repo/reads.js';
import { readTask } from '../tasks/repo/tasks.js';
import { createAutomationScriptHostHandlers } from './script-host.js';
import { isWebhookTriggerEvent } from './builtin-rules.js';
import { buildDispatchRuleEnvelope, matchesDispatchRuleFilters } from './dispatch-envelope.js';
import {
  EVENT_TRIGGER_LIMITS,
  type AutomationRuleEventType,
  type AutomationScriptRevisionRecord,
  type AutomationScriptRevisionSource,
  type AutomationScriptRevisionStatus,
  type EventTriggerBoardDataSource,
  type EventTriggerFilters,
  type EventTriggerSpec,
  type EventTriggerType,
} from './types.js';

const ALLOWED_ASSIST_FIELDS = new Set(['script', 'summary', 'expected_revision', 'mode']);

/**
 * Controlled tool offered ONLY to deterministic-script fallback tasks (`task.input.source_rule_id` +
 * `task.input.script_fallback_context`). Physically isolated to `{ script, summary, expected_revision, mode? }`
 * so no fallback task can ever widen permissions, change filters/guardrails, or touch other rules.
 */
export const automationScriptAssistTool = {
  type: 'function',
  function: {
    name: 'automation_script_assist',
    description:
      'Test and submit a targeted fix for the deterministic QuickJS automation script that triggered this fallback task. '
      + 'Hard control-plane boundaries: (1) permanently bound to this task\'s source_rule_id (never touches other rules); '
      + '(2) accepts ONLY { script, summary, expected_revision, mode? } — permissions, filters, guardrails, event type, and action_mode are physically immutable; '
      + '(3) enforces syntax/32KiB/forbidden-API check, strict dry-run replay of the failed event (must turn done or skip with zero blocked writes), and 7-day historical dry-run comparison (rejects regressions); '
      + '(4) records full version history in automation_script_revisions for one-click rollback and enforces the rule\'s self_heal_mode (auto_apply / propose_only / disabled) and daily auto-heal cap. '
      + 'Pass mode:"dry_run_only" to verify before committing, or mode:"commit" (default) to apply/propose.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['script', 'summary', 'expected_revision'],
      properties: {
        script: {
          type: 'string',
          minLength: 1,
          maxLength: AUTOMATION_SCRIPT_LIMITS.max_script_bytes,
          description: 'Complete replacement QuickJS automation script source defining async function run(event, ctx) (<= 32 KiB).',
        },
        summary: {
          type: 'string',
          minLength: 1,
          maxLength: EVENT_TRIGGER_LIMITS.max_script_summary_length,
          description: 'Concise summary of the root cause and fix applied to the script.',
        },
        expected_revision: {
          type: 'integer',
          minimum: 1,
          description: 'Current script_revision of the bound rule (optimistic concurrency lock).',
        },
        mode: {
          type: 'string',
          enum: ['dry_run_only', 'commit'],
          description: 'Optional: "dry_run_only" validates and runs failed-event + 7-day dry-run without persisting; "commit" (default) persists under self_heal_mode.',
        },
      },
    },
  },
};

export interface AutomationScriptSelfHealNotification {
  rule_id: string;
  rule_name: string;
  project_id: string;
  mode: 'auto_apply' | 'propose_only' | 'rollback' | 'proposal_applied' | 'daily_limit_reached';
  previous_script_revision: number;
  script_revision: number | null;
  revision_id: string | null;
  source_task_id: string | null;
  summary: string;
  permissions_unchanged: true;
  permission_display: PermissionGrantDisplay;
  rollback_available: boolean;
  console_path: string;
  console_url: string | null;
  summary_zh: string;
}

function resolveSpecPermissionGrant(spec: EventTriggerSpec): GithubPermissionGrant {
  if (spec.permissions && typeof spec.permissions === 'object') return spec.permissions;
  return permissionGrantFromWrites(
    spec.script?.workflow_dispatch_policy ? ['workflow_dispatch'] : [],
    null,
    'none',
  );
}

export async function formatRulePermissionDisplayForNotification(
  store: Store,
  projectId: string,
  spec: EventTriggerSpec,
): Promise<PermissionGrantDisplay> {
  const policy = await readPolicy(store, projectId);
  return formatPermissionGrantDisplay(resolveSpecPermissionGrant(spec), {
    ceiling: projectCeiling(store, projectId, policy),
    autoMergePolicy: autoMergePolicy(store, projectId, policy ?? {}),
    allowedWorkflows: spec.script?.workflow_dispatch_policy?.allowed_workflows,
    boardDataRuleIds: spec.script?.board_data_rule_ids,
  });
}

export function buildScriptSelfHealNotification(input: {
  ruleId: string;
  ruleName: string;
  projectId: string;
  mode: AutomationScriptSelfHealNotification['mode'];
  previousScriptRevision: number;
  scriptRevision: number | null;
  revisionId: string | null;
  sourceTaskId: string | null;
  summary: string;
  permissionDisplay: PermissionGrantDisplay;
  origin?: string | null;
}): AutomationScriptSelfHealNotification {
  const consolePath = `#/projects/${encodeURIComponent(input.projectId)}/automation`;
  const consoleUrl = input.origin ? `${input.origin.replace(/\/+$/, '')}/${consolePath}` : null;
  const actionLine =
    input.mode === 'auto_apply'
      ? `确定性脚本「${input.ruleName}」已自动自愈生效（v${input.previousScriptRevision} → v${input.scriptRevision}），支持在「自动化规则」页一键回滚。`
      : input.mode === 'propose_only'
        ? `确定性脚本「${input.ruleName}」（当前 v${input.previousScriptRevision}）已生成待审批候选修订，请在「自动化规则」页查看 Diff 与 7 天干跑对比后确认应用。`
        : input.mode === 'rollback'
          ? `确定性脚本「${input.ruleName}」已回滚（v${input.previousScriptRevision} → v${input.scriptRevision}）。`
          : input.mode === 'proposal_applied'
            ? `确定性脚本「${input.ruleName}」已审批应用候选修订（v${input.previousScriptRevision} → v${input.scriptRevision}）。`
            : `确定性脚本「${input.ruleName}」（v${input.previousScriptRevision}）已达今日自动自愈上限，已停止自动改写并转人工确认。`;
  const summaryZh = `${actionLine} 变更摘要：${input.summary}。权限未变（${input.permissionDisplay.summary_zh}）。`;
  return {
    rule_id: input.ruleId,
    rule_name: input.ruleName,
    project_id: input.projectId,
    mode: input.mode,
    previous_script_revision: input.previousScriptRevision,
    script_revision: input.scriptRevision,
    revision_id: input.revisionId,
    source_task_id: input.sourceTaskId,
    summary: input.summary,
    permissions_unchanged: true,
    permission_display: input.permissionDisplay,
    rollback_available: input.mode === 'auto_apply' || input.mode === 'proposal_applied' || input.mode === 'rollback',
    console_path: consolePath,
    console_url: consoleUrl,
    summary_zh: summaryZh,
  };
}

/**
 * Reads the latest script self-heal notification recorded for a fallback task (covering `auto_apply`,
 * `propose_only`, `daily_limit_reached`, and post-approval `proposal_applied`) for Feishu/console notifications.
 */
export async function readTaskScriptSelfHealNotification(
  store: Store,
  taskId: string,
  origin?: string | null,
): Promise<AutomationScriptSelfHealNotification | null> {
  const applyOrigin = (n: AutomationScriptSelfHealNotification): AutomationScriptSelfHealNotification => {
    if (!origin || !n.console_path) return n;
    return {
      ...n,
      console_url: `${origin.replace(/\/+$/, '')}/${n.console_path}`,
    };
  };

  const buildFromRevision = async (rev: Row): Promise<AutomationScriptSelfHealNotification> => {
    const projectId = String(rev.project_id);
    const spec = JSON.parse(String(rev.rule_spec)) as EventTriggerSpec;
    const permissionDisplay = await formatRulePermissionDisplayForNotification(store, projectId, spec);
    const kind = String(rev.source_kind);
    const status = String(rev.status);
    const mode: AutomationScriptSelfHealNotification['mode'] =
      kind === 'auto_heal'
        ? 'auto_apply'
        : kind === 'rollback'
          ? 'rollback'
          : (kind === 'proposal' && status === 'proposed')
            ? 'propose_only'
            : 'proposal_applied';
    return buildScriptSelfHealNotification({
      ruleId: String(rev.trigger_id),
      ruleName: String(rev.rule_name || spec.name || rev.trigger_id),
      projectId,
      mode,
      previousScriptRevision: Number(rev.previous_revision ?? 1),
      scriptRevision: rev.script_revision != null ? Number(rev.script_revision) : null,
      revisionId: String(rev.id),
      sourceTaskId: taskId,
      summary: String(rev.summary || ''),
      permissionDisplay,
      origin,
    });
  };

  // Primary source: persisted structured `script_self_heal_notification` task logs (covers daily_limit_reached & proposal_applied!).
  const logRows = await store.pg.sql`
    SELECT id, content, content_ref, created_at
      FROM task_logs
     WHERE task_id = ${taskId}
       AND content LIKE '%"script_self_heal_notification"%'
     ORDER BY created_at DESC, id DESC
     LIMIT 10
  `;
  for (const row of logRows) {
    let raw: string;
    try {
      raw = await logContent(store, row);
    } catch {
      continue;
    }
    let parsed: Record<string, unknown> | null = null;
    try {
      const val = JSON.parse(raw);
      if (val && typeof val === 'object' && !Array.isArray(val)) parsed = val as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!parsed || parsed.type !== 'script_self_heal_notification' || typeof parsed.mode !== 'string') continue;

    // If the newest log was `propose_only`, cross-check whether an admin subsequently approved and applied that proposal.
    if (parsed.mode === 'propose_only' && typeof parsed.revision_id === 'string' && parsed.revision_id) {
      const [proposalRow] = await store.pg.sql`
        SELECT status FROM automation_script_revisions WHERE id = ${parsed.revision_id} LIMIT 1
      `;
      if (proposalRow && String(proposalRow.status) === 'applied') {
        const [appliedRev] = await store.pg.sql`
          SELECT r.*, t.name AS rule_name, t.spec AS rule_spec
            FROM automation_script_revisions r
            JOIN project_event_triggers t ON t.id = r.trigger_id AND t.project_id = r.project_id
           WHERE r.source_task_id = ${taskId}
             AND r.status = 'applied'
             AND r.source_kind <> 'proposal'
           ORDER BY r.created_at_ms DESC, r.id DESC
           LIMIT 1
        `;
        if (appliedRev) return await buildFromRevision(appliedRev);
      }
    }

    const { type: _ignoredType, ...rest } = parsed;
    return applyOrigin(rest as unknown as AutomationScriptSelfHealNotification);
  }

  // Fallback for legacy rows or pruned trajectory logs: reconstruct from `automation_script_revisions`.
  const [rev] = await store.pg.sql`
    SELECT r.*, t.name AS rule_name, t.spec AS rule_spec
      FROM automation_script_revisions r
      JOIN project_event_triggers t ON t.id = r.trigger_id AND t.project_id = r.project_id
     WHERE r.source_task_id = ${taskId}
       AND r.source_kind IN ('auto_heal', 'proposal', 'manual', 'rollback')
     ORDER BY r.created_at_ms DESC, CASE WHEN r.status = 'applied' AND r.source_kind <> 'proposal' THEN 0 ELSE 1 END, r.id DESC
     LIMIT 1
  `;
  if (!rev) return null;
  return await buildFromRevision(rev);
}

/** Compact deterministic line-level unified diff for revision audit trails. */
export function buildCompactScriptDiff(before: string | null | undefined, after: string): string {
  const prevLines = before ? before.split('\n') : [];
  const nextLines = after.split('\n');
  if (!before) {
    return nextLines.slice(0, 120).map(l => `+ ${l}`).join('\n');
  }
  const out: string[] = [];
  const maxLen = Math.max(prevLines.length, nextLines.length);
  for (let i = 0; i < maxLen && out.length < 160; i++) {
    const a = prevLines[i];
    const b = nextLines[i];
    if (a === b) continue;
    if (a !== undefined) out.push(`- L${i + 1}: ${a}`);
    if (b !== undefined) out.push(`+ L${i + 1}: ${b}`);
  }
  return out.length ? out.join('\n') : '(no line changes)';
}

export function projectScriptRevisionRow(row: Row): AutomationScriptRevisionRecord {
  const parseObj = (raw: unknown): Record<string, unknown> | null => {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  return {
    id: String(row.id),
    trigger_id: String(row.trigger_id),
    project_id: String(row.project_id),
    script_revision: row.script_revision != null ? Number(row.script_revision) : null,
    previous_revision: row.previous_revision != null ? Number(row.previous_revision) : null,
    source_kind: String(row.source_kind) as AutomationScriptRevisionSource,
    status: String(row.status) as AutomationScriptRevisionStatus,
    script: String(row.script),
    previous_script: row.previous_script != null ? String(row.previous_script) : null,
    script_digest: String(row.script_digest),
    summary: String(row.summary),
    diff_text: row.diff_text != null ? String(row.diff_text) : null,
    source_task_id: row.source_task_id ? String(row.source_task_id) : null,
    failed_event: parseObj(row.failed_event_json),
    dry_run_comparison: parseObj(row.dry_run_comparison_json),
    actor_id: String(row.actor_id),
    day: Number(row.day || 0),
    created_at_ms: Number(row.created_at_ms || 0),
    created_at: String(row.created_at || ''),
  };
}

export async function recordAutomationScriptRevision(
  store: Store,
  input: {
    triggerId: string;
    projectId: string;
    scriptRevision: number | null;
    previousRevision: number | null;
    sourceKind: AutomationScriptRevisionSource;
    status: AutomationScriptRevisionStatus;
    script: string;
    previousScript: string | null;
    summary: string;
    sourceTaskId?: string | null;
    failedEvent?: Record<string, unknown> | null;
    dryRunComparison?: Record<string, unknown> | null;
    actorId: string;
    nowMs: number;
  },
): Promise<string> {
  const id = `asr_${randomId().slice(0, 16)}`;
  const day = Math.floor(input.nowMs / 86_400_000);
  const diffText = buildCompactScriptDiff(input.previousScript, input.script);
  await oldSql(store.pg).run(
    `INSERT INTO automation_script_revisions
      (id, trigger_id, project_id, script_revision, previous_revision, source_kind, status,
       script, previous_script, script_digest, summary, diff_text, source_task_id,
       failed_event_json, dry_run_comparison_json, actor_id, day, created_at_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.triggerId,
    input.projectId,
    input.scriptRevision,
    input.previousRevision,
    input.sourceKind,
    input.status,
    input.script,
    input.previousScript,
    computeScriptDigest(input.script),
    input.summary.slice(0, EVENT_TRIGGER_LIMITS.max_script_summary_length),
    diffText,
    input.sourceTaskId ?? null,
    input.failedEvent ? JSON.stringify(input.failedEvent) : null,
    input.dryRunComparison ? JSON.stringify(input.dryRunComparison) : null,
    input.actorId,
    day,
    input.nowMs,
    new Date(input.nowMs).toISOString(),
  );
  return id;
}

export function structuredMatchesEventEnvelope(
  event: EventTriggerType,
  filters: EventTriggerFilters,
  env: CanonicalEventEnvelope,
): boolean {
  const d = env.data;
  if (event === 'workflow_run' || event === 'workflow_job') {
    const wfName = String(d.workflow_name ?? d.workflow ?? '');
    const wfPath = String(d.workflow_path ?? '');
    const branch = String(d.branch ?? '');
    const conclusion = typeof d.conclusion === 'string' ? d.conclusion.toLowerCase() : '';
    const triggerEvent = typeof d.trigger_event === 'string' ? d.trigger_event.toLowerCase() : '';
    const jobName = String(d.job_name ?? '');
    if (filters.workflow && !matchesWorkflowPattern(wfName, wfPath, filters.workflow)) return false;
    if (event === 'workflow_job' && filters.job_name && !matchesBranchPattern(jobName.toLowerCase(), filters.job_name.toLowerCase())) return false;
    if (filters.branch && !matchesBranchPattern(branch, filters.branch)) return false;
    if (filters.conclusions?.length && (!conclusion || !filters.conclusions.includes(conclusion))) return false;
    if (event === 'workflow_run' && filters.trigger_events?.length) {
      const matched = Boolean(triggerEvent && filters.trigger_events.includes(triggerEvent));
      const fallback = Boolean(d.schedule_guard_fallback && triggerEvent === 'workflow_dispatch' && filters.trigger_events.includes('schedule'));
      if (!matched && !fallback) return false;
    }
    return true;
  }
  if (event === 'status') {
    const context = String(d.context ?? '');
    const state = typeof d.state === 'string' ? d.state.toLowerCase() : '';
    const branches = Array.isArray(d.branches) && d.branches.length
      ? d.branches.map(String)
      : (typeof d.branch === 'string' && d.branch ? [d.branch] : []);
    if (filters.context && !matchesBranchPattern(context.toLowerCase(), filters.context.toLowerCase())) return false;
    const states = filters.states?.length ? filters.states : filters.state ? [filters.state] : [];
    if (states.length && (!state || !states.includes(state as any))) return false;
    if (filters.branch && !branches.some(b => matchesBranchPattern(b, filters.branch!))) return false;
    return true;
  }
  if (event === 'check_run') {
    const checkName = String(d.check_name ?? '');
    const conclusion = typeof d.conclusion === 'string' ? d.conclusion.toLowerCase() : (typeof d.check_conclusion === 'string' ? d.check_conclusion.toLowerCase() : '');
    const branch = String(d.branch ?? '');
    if (filters.check_name && !matchesBranchPattern(checkName.toLowerCase(), filters.check_name.toLowerCase())) return false;
    if (filters.branch && !matchesBranchPattern(branch, filters.branch)) return false;
    if (filters.conclusions?.length && (!conclusion || !filters.conclusions.includes(conclusion))) return false;
    return true;
  }
  const sources = filters.sources?.length ? filters.sources : ['oidc'];
  const source = typeof d.source === 'string' ? d.source.toLowerCase() : '';
  if (!sources.includes(source as EventTriggerBoardDataSource)) return false;
  if (filters.rule_ids?.length && !filters.rule_ids.includes(String(d.rule_id ?? ''))) return false;
  const paths = Array.isArray(d.paths) ? d.paths.map(String) : [];
  if (filters.path_prefix && !paths.some(p => p === filters.path_prefix || p.startsWith(`${filters.path_prefix}/`))) return false;
  return true;
}

/** Loads up to `limit` historical canonical events from the last 7 days for a project & automation rule event type. */
export async function loadRecentTriggerSampleEnvelopes(
  store: Store,
  projectId: string,
  event: AutomationRuleEventType,
  filters: EventTriggerFilters,
  nowMs: number,
  limit = 20,
): Promise<Array<{ envelope: CanonicalEventEnvelope; created_at: number }>> {
  const sinceMs = nowMs - 7 * 86_400_000;
  const repository = String(store.directory.project(projectId)?.full_name ?? projectId);
  const matched: Array<{ envelope: CanonicalEventEnvelope; created_at: number }> = [];
  const seenDedup = new Set<string>();

  if (!isWebhookTriggerEvent(event)) {
    const sinceIso = new Date(sinceMs).toISOString();
    const dispatchRows = await store.pg.sql`
      SELECT id, type, object_type, object_number, delivery_id, facts, created_at
        FROM dispatch_events
       WHERE repository_id = ${projectId}
         AND type = ${event}
         AND created_at >= ${sinceIso}
       ORDER BY created_at DESC, seq DESC
       LIMIT 200
    `;
    for (const row of dispatchRows) {
      if (matched.length >= limit) break;
      const dedupKey = `dispatch:${String(row.id)}`;
      if (seenDedup.has(dedupKey)) continue;
      let facts: Record<string, unknown> = {};
      try { facts = JSON.parse(String(row.facts || '{}')) as Record<string, unknown>; } catch { continue; }
      if (!matchesDispatchRuleFilters(filters, event, facts)) continue;
      const parsedMs = Date.parse(String(row.created_at || ''));
      const createdMs = Number.isFinite(parsedMs) ? parsedMs : nowMs;
      const env = buildDispatchRuleEnvelope(store, {
        projectId,
        repository,
        eventType: event,
        dispatchEventId: String(row.id),
        facts,
        occurredAtMs: createdMs,
      });
      seenDedup.add(dedupKey);
      matched.push({ envelope: env, created_at: createdMs });
    }
    return matched;
  }

  const canonicalType = resolveCanonicalEventType(event);
  if (!canonicalType) return [];

  const feedRows = await store.pg.sql`
    SELECT project_id, event_type, dedup_key, payload, created_at
      FROM channel_event_feed
     WHERE project_id = ${projectId}
       AND event_type = ${canonicalType}
       AND created_at >= ${sinceMs}
     ORDER BY created_at DESC, id DESC
     LIMIT 200
  `;
  for (const row of feedRows) {
    if (matched.length >= limit) break;
    const dedupKey = String(row.dedup_key);
    if (seenDedup.has(dedupKey)) continue;
    let payload: Json = {};
    try { payload = JSON.parse(String(row.payload || '{}')) as Json; } catch { continue; }
    const env = fromChannelEventItem({
      project_id: projectId,
      repository,
      event_type: canonicalType,
      dedup_key: dedupKey,
      created_at: Number(row.created_at),
      payload,
    }, store);
    if (structuredMatchesEventEnvelope(event, filters, env)) {
      seenDedup.add(dedupKey);
      matched.push({ envelope: env, created_at: Number(row.created_at) });
    }
  }

  if (matched.length < limit) {
    const runRows = await store.pg.sql`
      SELECT dedup_key, event_type, facts_json, created_at_ms
        FROM project_event_trigger_runs
       WHERE project_id = ${projectId}
         AND event_type = ${event}
         AND created_at_ms >= ${sinceMs}
       ORDER BY created_at_ms DESC, id DESC
       LIMIT 200
    `;
    for (const row of runRows) {
      if (matched.length >= limit) break;
      const dedupKey = String(row.dedup_key);
      if (seenDedup.has(dedupKey)) continue;
      let facts: Record<string, unknown> = {};
      try { facts = JSON.parse(String(row.facts_json || '{}')) as Record<string, unknown>; } catch { continue; }
      const env = fromProjectTriggerFacts({
        project_id: projectId,
        repository,
        event_type: event,
        dedup_key: dedupKey,
        facts,
        occurred_at_ms: Number(row.created_at_ms),
        store,
      });
      if (structuredMatchesEventEnvelope(event, filters, env)) {
        seenDedup.add(dedupKey);
        matched.push({ envelope: env, created_at: Number(row.created_at_ms) });
      }
    }
  }
  return matched;
}

export interface ExecuteAutomationScriptAssistOptions {
  store: Store;
  task: Row;
  args: unknown;
  githubUrl?: string;
  boards?: PublicBoards;
  /** Optional custom dry-run handler factory (used by tests to stub GitHub reads without external HTTP). */
  createDryRunHandlers?: (envelope: CanonicalEventEnvelope, spec: EventTriggerSpec, triggerId: string, scriptRevision: number) => AutomationScriptHostHandlers;
  now?: () => number;
}

/**
 * Executes the controlled `automation_script_assist` tool for a script fallback task,
 * strictly enforcing all 5 anti-escalation hard boundaries:
 * 1. Single-rule binding (`task.input.source_rule_id` from persisted DB row only).
 * 2. Physical field whitelist (`{ script, summary, expected_revision, mode? }` only; DB touches ONLY script code & revision).
 * 3. Mandatory validation gates: syntax/32KiB/forbidden-API + failed event dry-run replay turning green + 7-day historical dry-run regression check.
 * 4. Full version retention in `automation_script_revisions`, `self_heal_mode` (`auto_apply`/`propose_only`/`disabled`), daily auto-heal limit, and audit log.
 * 5. Runtime permission wall (`ctx.github.write` re-verified against live `capability_ceiling` & rule `github_write_tier` on every execution).
 */
export async function executeAutomationScriptAssist(
  opts: ExecuteAutomationScriptAssistOptions,
): Promise<Record<string, unknown>> {
  const { store, args } = opts;
  const nowMs = opts.now ? opts.now() : Date.now();
  const projectId = String(opts.task.repository_id);
  const taskId = String(opts.task.id);

  // Boundary 1: Read binding strictly from persisted task record (never from tool arguments).
  const liveTask = await readTask(store, taskId) ?? opts.task;
  let parsedInput: Record<string, any> = {};
  try { parsedInput = taskInput(store, liveTask.input); } catch { parsedInput = {}; }
  const sourceRuleId = typeof parsedInput.source_rule_id === 'string' && parsedInput.source_rule_id.trim()
    ? parsedInput.source_rule_id.trim()
    : null;
  const fallbackCtx = parsedInput.script_fallback_context && typeof parsedInput.script_fallback_context === 'object'
    ? (parsedInput.script_fallback_context as Record<string, any>)
    : null;
  if (!sourceRuleId || !fallbackCtx || !fallbackCtx.event) {
    return {
      ok: false,
      error: 'script_assist_not_authorized',
      detail: 'automation_script_assist is only available to tasks created as a deterministic script fallback bound to a source_rule_id.',
    };
  }

  // Boundary 2: Physical field whitelist rejection (blocks any attempt to pass permissions/filters/guardrails/rule_id).
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: 'invalid_arguments', detail: 'automation_script_assist requires { script, summary, expected_revision, mode? }.' };
  }
  const rawObj = args as Record<string, unknown>;
  const forbiddenFields = Object.keys(rawObj).filter(k => !ALLOWED_ASSIST_FIELDS.has(k));
  if (forbiddenFields.length > 0) {
    return {
      ok: false,
      error: 'script_assist_forbidden_field',
      forbidden_fields: forbiddenFields,
      detail: `automation_script_assist physically forbids fields outside { script, summary, expected_revision, mode }: rejected ${forbiddenFields.join(', ')}. Permissions, filters, guardrails, and rule_id cannot be modified by script self-healing.`,
    };
  }

  const newScript = typeof rawObj.script === 'string' ? rawObj.script : '';
  const summary = typeof rawObj.summary === 'string' ? rawObj.summary.trim() : '';
  const expectedRevision = Number(rawObj.expected_revision);
  const mode: 'dry_run_only' | 'commit' = rawObj.mode === 'dry_run_only' ? 'dry_run_only' : 'commit';
  if (rawObj.mode !== undefined && rawObj.mode !== 'dry_run_only' && rawObj.mode !== 'commit') {
    return { ok: false, error: 'invalid_arguments', detail: 'mode must be "dry_run_only" or "commit".' };
  }
  if (!newScript.trim()) {
    return { ok: false, error: 'invalid_arguments', detail: 'script must be a non-empty string.' };
  }
  if (!summary || summary.length > EVENT_TRIGGER_LIMITS.max_script_summary_length) {
    return { ok: false, error: 'invalid_arguments', detail: `summary must be 1..${EVENT_TRIGGER_LIMITS.max_script_summary_length} characters.` };
  }
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    return { ok: false, error: 'invalid_arguments', detail: 'expected_revision must be a positive integer.' };
  }

  const db = oldSql(store.pg);
  const triggerRow = await db.get(
    "SELECT * FROM project_event_triggers WHERE id=? AND project_id=? AND state<>'deleted'",
    sourceRuleId,
    projectId,
  );
  if (!triggerRow) {
    return { ok: false, error: 'event_trigger_not_found', detail: `Bound trigger rule "${sourceRuleId}" was not found in this project.` };
  }
  let spec: EventTriggerSpec;
  try {
    spec = JSON.parse(String(triggerRow.spec)) as EventTriggerSpec;
  } catch {
    return { ok: false, error: 'event_trigger_corrupt', detail: 'Bound trigger spec is unreadable.' };
  }
  const actionMode = String(triggerRow.action_mode || spec.action_mode || 'task');
  if (actionMode !== 'script' || !spec.script?.code) {
    return { ok: false, error: 'script_assist_not_script_rule', detail: 'Bound trigger rule is not configured in action_mode="script".' };
  }

  const currentScriptRevision = Number(triggerRow.script_revision || 1);
  if (mode === 'commit' && expectedRevision !== currentScriptRevision) {
    return {
      ok: false,
      error: 'script_revision_conflict',
      expected_revision: expectedRevision,
      current_revision: currentScriptRevision,
      detail: `Script revision mismatch: expected ${expectedRevision}, current is ${currentScriptRevision}. Re-read the latest script revision before committing.`,
    };
  }

  // Gate 3a: Syntax, <= 32 KiB, forbidden API check, and top-level run(event, ctx) presence.
  const validation = await validateAutomationScript(newScript);
  if (!validation.valid) {
    return {
      ok: false,
      error: 'script_validation_failed',
      validation,
      detail: validation.reason || 'Script failed syntax or security validation.',
    };
  }

  const repository = (await readRepository(store, projectId))!;
  const permissions = spec.permissions ?? permissionGrantFromWrites(spec.task?.writes ?? [], triggerRow.github_write_tier as any);
  const failedEvent = fallbackCtx.event as CanonicalEventEnvelope;
  const readCache = new Map<string, AutomationScriptHostResponse>();
  const disposers: Array<() => Promise<void>> = [];

  const makeHandlers = (envelope: CanonicalEventEnvelope, scriptRev: number): AutomationScriptHostHandlers => {
    if (opts.createDryRunHandlers) {
      return opts.createDryRunHandlers(envelope, spec, sourceRuleId, scriptRev);
    }
    const session = createAutomationScriptHostHandlers({
      store,
      repository,
      triggerId: sourceRuleId,
      scriptRevision: scriptRev,
      dedupKey: `dryrun:${envelope.dedup_key}`,
      spec,
      permissions,
      dryRun: true,
      githubUrl: opts.githubUrl,
      boards: opts.boards,
      readCache,
      now: () => nowMs,
    });
    disposers.push(session.dispose);
    return session.handlers;
  };

  const ruleContext: AutomationScriptRuleContext = {
    id: sourceRuleId,
    name: spec.name,
    revision: Number(triggerRow.revision || 1),
    script_revision: currentScriptRevision + 1,
    dry_run: true,
    project_id: projectId,
    repository: String(repository.full_name),
    permissions,
  };

  try {
    // Gate 3b: Strict dry-run replay of the exact failed event MUST turn green (`done` or `skip`) with zero blocked writes!
    const failedReplay = await runAutomationScript({
      script: newScript,
      envelope: failedEvent,
      rule: ruleContext,
      handlers: makeHandlers(failedEvent, currentScriptRevision + 1),
      dryRun: true,
    });
    const blockedWrites = failedReplay.planned_writes.filter(w => !w.allowed);
    const replayGreen = failedReplay.ok
      && (failedReplay.outcome === 'done' || failedReplay.outcome === 'skip')
      && blockedWrites.length === 0;
    if (!replayGreen) {
      return {
        ok: false,
        error: 'script_assist_failed_event_not_green',
        detail: !failedReplay.ok
          ? `Replaying the failed event still errored (${failedReplay.error_code ?? 'error'}): ${failedReplay.reason ?? ''}`
          : failedReplay.outcome === 'escalate'
            ? `Replaying the failed event still escalated: ${failedReplay.reason ?? ''}`
            : `Replaying the failed event attempted ${blockedWrites.length} disallowed write(s): ${blockedWrites.map(w => `${w.kind}:${w.error}`).join(', ')}`,
        replay: {
          outcome: failedReplay.outcome,
          summary: failedReplay.summary ?? null,
          reason: failedReplay.reason ?? null,
          error_code: failedReplay.error_code ?? null,
          line: failedReplay.line ?? null,
          planned_writes: failedReplay.planned_writes,
          logs: failedReplay.logs,
        },
      };
    }

    // Gate 3c: Last 7 days historical sample dry-run comparison (old script vs new script) + regression guard.
    const recentSamples = await loadRecentTriggerSampleEnvelopes(store, projectId, spec.event, spec.filters, nowMs, 20);
    const sampleEnvelopes: CanonicalEventEnvelope[] = [];
    const seen = new Set<string>();
    const addSample = (env: CanonicalEventEnvelope) => {
      if (!seen.has(env.dedup_key)) {
        seen.add(env.dedup_key);
        sampleEnvelopes.push(env);
      }
    };
    addSample(failedEvent);
    for (const s of recentSamples) addSample(s.envelope);

    const oldDryRun = await dryRunAutomationScript({
      script: spec.script.code,
      envelopes: sampleEnvelopes,
      rule: { ...ruleContext, script_revision: currentScriptRevision },
      createHandlers: env => makeHandlers(env, currentScriptRevision),
    });
    const newDryRun = await dryRunAutomationScript({
      script: newScript,
      envelopes: sampleEnvelopes,
      rule: { ...ruleContext, script_revision: currentScriptRevision + 1 },
      createHandlers: env => makeHandlers(env, currentScriptRevision + 1),
    });

    const sampleDiffs: Array<{
      dedup_key: string;
      old_outcome: string;
      new_outcome: string;
      old_planned_writes: AutomationScriptPlannedWrite[];
      new_planned_writes: AutomationScriptPlannedWrite[];
      regressed: boolean;
      new_error_code?: string | null;
      new_reason?: string | null;
    }> = [];
    let regressedCount = 0;
    for (let i = 0; i < Math.min(oldDryRun.results.length, newDryRun.results.length); i++) {
      const oldItem = oldDryRun.results[i]!;
      const newItem = newDryRun.results[i]!;
      const oldWasGreen = oldItem.outcome === 'done' || oldItem.outcome === 'skip';
      const newHasBlockedWrite = newItem.planned_writes.some(w => !w.allowed);
      const regressed = (oldWasGreen && (newItem.outcome === 'error' || newHasBlockedWrite))
        || (newItem.outcome === 'error' && oldItem.outcome !== 'error');
      if (regressed) regressedCount++;
      sampleDiffs.push({
        dedup_key: newItem.dedup_key,
        old_outcome: oldItem.outcome,
        new_outcome: newItem.outcome,
        old_planned_writes: oldItem.planned_writes,
        new_planned_writes: newItem.planned_writes,
        regressed,
        ...(newItem.error_code ? { new_error_code: newItem.error_code } : {}),
        ...(newItem.reason ? { new_reason: newItem.reason } : {}),
      });
    }

    const comparison = {
      window_days: 7,
      samples_evaluated: sampleDiffs.length,
      old_counts: oldDryRun.counts,
      new_counts: newDryRun.counts,
      regressed_count: regressedCount,
      samples: sampleDiffs.slice(0, 20),
    };

    if (regressedCount > 0 || newDryRun.counts.error > oldDryRun.counts.error) {
      return {
        ok: false,
        error: 'script_assist_historical_regression',
        detail: `Candidate script regressed on ${regressedCount} historical sample(s) (old errors=${oldDryRun.counts.error}, new errors=${newDryRun.counts.error}). Fix regressions before committing.`,
        comparison,
      };
    }

    const diffText = buildCompactScriptDiff(spec.script.code, newScript);
    if (mode === 'dry_run_only') {
      return {
        ok: true,
        mode: 'dry_run_only',
        rule_id: sourceRuleId,
        current_script_revision: currentScriptRevision,
        diff_text: diffText,
        replay: {
          outcome: failedReplay.outcome,
          summary: failedReplay.summary ?? null,
          reason: failedReplay.reason ?? null,
          planned_writes: failedReplay.planned_writes,
        },
        comparison,
      };
    }

    // Boundary 4: Enforce self_heal_mode, daily auto-heal limit, full version retention, and audit trail.
    const selfHealMode = String(triggerRow.script_self_heal_mode || spec.script.self_heal_mode || 'auto_apply');
    if (selfHealMode === 'disabled') {
      return {
        ok: false,
        error: 'script_self_heal_disabled',
        detail: `Trigger "${spec.name}" has self_heal_mode="disabled"; script edits must be applied manually by a project administrator.`,
        diff_text: diffText,
        comparison,
      };
    }

    const maxAutoHealsPerDay = spec.script.max_auto_heals_per_day ?? EVENT_TRIGGER_LIMITS.default_script_auto_heals_per_day;
    const day = Math.floor(nowMs / 86_400_000);

    const permissionDisplay = await formatRulePermissionDisplayForNotification(store, projectId, spec);

    return await store.pg.transaction(async sql => {
      const [locked] = await sql`SELECT * FROM project_event_triggers WHERE id=${sourceRuleId} AND project_id=${projectId} FOR UPDATE`;
      if (!locked || locked.state === 'deleted') {
        return { ok: false, error: 'event_trigger_not_found', detail: 'Trigger was deleted concurrently.' };
      }
      const lockedRev = Number(locked.script_revision || 1);
      if (lockedRev !== expectedRevision) {
        return {
          ok: false,
          error: 'script_revision_conflict',
          expected_revision: expectedRevision,
          current_revision: lockedRev,
          detail: `Script revision changed concurrently (${expectedRevision} -> ${lockedRev}).`,
        };
      }
      const lockedSpec = JSON.parse(String(locked.spec)) as EventTriggerSpec;
      if ((locked.action_mode || lockedSpec.action_mode) !== 'script' || !lockedSpec.script) {
        return { ok: false, error: 'script_assist_not_script_rule', detail: 'Trigger is no longer in script mode.' };
      }

      if (selfHealMode === 'propose_only') {
        const revisionId = await recordAutomationScriptRevision(store, {
          triggerId: sourceRuleId,
          projectId,
          scriptRevision: null,
          previousRevision: lockedRev,
          sourceKind: 'proposal',
          status: 'proposed',
          script: newScript,
          previousScript: lockedSpec.script.code,
          summary,
          sourceTaskId: taskId,
          failedEvent: { dedup_key: failedEvent.dedup_key, event_type: failedEvent.event_type, occurred_at: failedEvent.occurred_at },
          dryRunComparison: comparison as unknown as Record<string, unknown>,
          actorId: `task:${taskId}`,
          nowMs,
        });
        const notification = buildScriptSelfHealNotification({
          ruleId: sourceRuleId,
          ruleName: lockedSpec.name,
          projectId,
          mode: 'propose_only',
          previousScriptRevision: lockedRev,
          scriptRevision: null,
          revisionId,
          sourceTaskId: taskId,
          summary,
          permissionDisplay,
        });
        await insertTaskLog(store, { id: taskId, repository_id: projectId }, JSON.stringify({
          type: 'script_self_heal_notification',
          ...notification,
        }), new Date(nowMs).toISOString()).catch(() => {});
        store.audit(`task:${taskId}`, 'event_trigger.script_proposed', `${sourceRuleId}:${revisionId} (from v${lockedRev})`, projectId);
        return {
          ok: true,
          applied: false,
          mode: 'propose_only',
          revision_id: revisionId,
          rule_id: sourceRuleId,
          current_script_revision: lockedRev,
          diff_text: diffText,
          permission_display: permissionDisplay,
          self_heal_notification: notification,
          replay: {
            outcome: failedReplay.outcome,
            summary: failedReplay.summary ?? null,
            reason: failedReplay.reason ?? null,
            planned_writes: failedReplay.planned_writes,
          },
          comparison,
          message: 'Rule self_heal_mode is propose_only: validated candidate script saved as a proposal for administrator review/approval.',
        };
      }

      // auto_apply mode: enforce daily auto-heal limit!
      const [usedRow] = await sql`
        SELECT COUNT(*)::int AS count
          FROM automation_script_revisions
         WHERE trigger_id = ${sourceRuleId}
           AND source_kind = 'auto_heal'
           AND status = 'applied'
           AND day = ${day}
      `;
      const usedToday = Number(usedRow?.count ?? 0);
      if (usedToday >= maxAutoHealsPerDay) {
        const limitNotification = buildScriptSelfHealNotification({
          ruleId: sourceRuleId,
          ruleName: lockedSpec.name,
          projectId,
          mode: 'daily_limit_reached',
          previousScriptRevision: lockedRev,
          scriptRevision: null,
          revisionId: null,
          sourceTaskId: taskId,
          summary,
          permissionDisplay,
        });
        await insertTaskLog(store, { id: taskId, repository_id: projectId }, JSON.stringify({
          type: 'script_self_heal_notification',
          ...limitNotification,
        }), new Date(nowMs).toISOString()).catch(() => {});
        return {
          ok: false,
          error: 'script_auto_heal_daily_limit_reached',
          used: usedToday,
          limit: maxAutoHealsPerDay,
          detail: `Rule "${lockedSpec.name}" reached its daily auto-heal limit (${usedToday}/${maxAutoHealsPerDay}). Report the verified fix for human review.`,
          diff_text: diffText,
          permission_display: permissionDisplay,
          self_heal_notification: limitNotification,
          comparison,
        };
      }

      const nextScriptRevision = lockedRev + 1;
      const previousScript = lockedSpec.script.code;
      // Physically mutate ONLY script.code and script.updated_summary; every permission/filter/guardrail field stays byte-for-byte untouched!
      const updatedSpec: EventTriggerSpec = {
        ...lockedSpec,
        script: {
          ...lockedSpec.script,
          code: newScript,
          updated_summary: summary,
        },
      };

      const revisionId = await recordAutomationScriptRevision(store, {
        triggerId: sourceRuleId,
        projectId,
        scriptRevision: nextScriptRevision,
        previousRevision: lockedRev,
        sourceKind: 'auto_heal',
        status: 'applied',
        script: newScript,
        previousScript,
        summary,
        sourceTaskId: taskId,
        failedEvent: { dedup_key: failedEvent.dedup_key, event_type: failedEvent.event_type, occurred_at: failedEvent.occurred_at },
        dryRunComparison: comparison as unknown as Record<string, unknown>,
        actorId: `task:${taskId}`,
        nowMs,
      });

      await sql`
        UPDATE project_event_triggers
           SET spec = ${JSON.stringify(updatedSpec)},
               script_revision = ${nextScriptRevision},
               revision = revision + 1,
               updated_at = ${nowMs}
         WHERE id = ${sourceRuleId} AND project_id = ${projectId}
      `;
      await store.notifications.notify('dispatch', 'rules');
      const notification = buildScriptSelfHealNotification({
        ruleId: sourceRuleId,
        ruleName: lockedSpec.name,
        projectId,
        mode: 'auto_apply',
        previousScriptRevision: lockedRev,
        scriptRevision: nextScriptRevision,
        revisionId,
        sourceTaskId: taskId,
        summary,
        permissionDisplay,
      });
      await insertTaskLog(store, { id: taskId, repository_id: projectId }, JSON.stringify({
        type: 'script_self_heal_notification',
        ...notification,
      }), new Date(nowMs).toISOString()).catch(() => {});
      store.audit(
        `task:${taskId}`,
        'event_trigger.script_auto_healed',
        `${sourceRuleId}: v${lockedRev} -> v${nextScriptRevision} (${summary.slice(0, 120)})`,
        projectId,
      );

      return {
        ok: true,
        applied: true,
        mode: 'auto_apply',
        revision_id: revisionId,
        rule_id: sourceRuleId,
        previous_script_revision: lockedRev,
        script_revision: nextScriptRevision,
        auto_heals_used_today: usedToday + 1,
        auto_heals_daily_limit: maxAutoHealsPerDay,
        diff_text: diffText,
        permission_display: permissionDisplay,
        self_heal_notification: notification,
        replay: {
          outcome: failedReplay.outcome,
          summary: failedReplay.summary ?? null,
          reason: failedReplay.reason ?? null,
          planned_writes: failedReplay.planned_writes,
        },
        comparison,
      };
    });
  } finally {
    for (const d of disposers) await d().catch(() => {});
  }
}

export async function listEventTriggerScriptRevisions(
  store: Store,
  projectId: string,
  triggerId: string,
  options: { offset?: number; limit?: number } = {},
): Promise<{ revisions: AutomationScriptRevisionRecord[]; total: number; next_offset: number | null }> {
  const offset = typeof options.offset === 'number' && Number.isSafeInteger(options.offset) && options.offset >= 0 ? options.offset : 0;
  const limit = typeof options.limit === 'number' && Number.isSafeInteger(options.limit) && options.limit >= 1
    ? Math.min(options.limit, 100)
    : 30;
  const db = oldSql(store.pg);
  const total = Number(
    (await db.get(
      'SELECT COUNT(*) AS count FROM automation_script_revisions WHERE project_id=? AND trigger_id=?',
      projectId,
      triggerId,
    ))?.count ?? 0,
  );
  const rows = await db.all(
    `SELECT * FROM automation_script_revisions
      WHERE project_id=? AND trigger_id=?
      ORDER BY created_at_ms DESC, id DESC
      LIMIT ? OFFSET ?`,
    projectId,
    triggerId,
    limit,
    offset,
  );
  const revisions = rows.map(projectScriptRevisionRow);
  const nextOffset = offset + revisions.length < total ? offset + revisions.length : null;
  return { revisions, total, next_offset: nextOffset };
}

/**
 * One-click rollback of a deterministic script rule to any retained historical `target_script_revision`.
 * Strictly touches ONLY `spec.script.code` & `script_revision` (never modifies permissions/filters/guardrails).
 */
export async function rollbackEventTriggerScript(
  store: Store,
  actor: ActorContext,
  projectId: string,
  args: { id: string; target_script_revision: number; reason?: string },
  clock: () => number = Date.now,
): Promise<{
  trigger_id: string;
  previous_script_revision: number;
  script_revision: number;
  rolled_back_to: number;
  revision_id: string;
  permission_display: PermissionGrantDisplay;
  self_heal_notification: AutomationScriptSelfHealNotification;
}> {
  authorize(actor, 'schedules.manage', { project_id: projectId });
  authorize(actor, 'config.write', { project_id: projectId });

  const id = typeof args.id === 'string' ? args.id.trim() : '';
  const targetRev = Number(args.target_script_revision);
  if (!id || !Number.isSafeInteger(targetRev) || targetRev < 1) {
    return fail(400, 'invalid_management_arguments', 'target_script_revision');
  }
  const reason = typeof args.reason === 'string' && args.reason.trim()
    ? args.reason.trim().slice(0, 400)
    : `一键回滚到脚本版本 v${targetRev}`;

  const outcome = await store.pg.transaction(async sql => {
    const [trigger] = await sql`
      SELECT * FROM project_event_triggers
       WHERE id = ${id} AND project_id = ${projectId}
       FOR UPDATE
    `;
    if (!trigger || trigger.state === 'deleted') return fail(404, 'event_trigger_not_found');
    const spec = JSON.parse(String(trigger.spec)) as EventTriggerSpec;
    if ((trigger.action_mode || spec.action_mode) !== 'script' || !spec.script) {
      return fail(409, 'event_trigger_not_script_mode');
    }
    const [targetRow] = await sql`
      SELECT * FROM automation_script_revisions
       WHERE trigger_id = ${id} AND project_id = ${projectId} AND script_revision = ${targetRev}
       LIMIT 1
    `;
    if (!targetRow) return fail(404, 'script_revision_not_found');

    const currentRev = Number(trigger.script_revision || 1);
    const nextRev = currentRev + 1;
    const nowMs = clock();
    const targetCode = String(targetRow.script);
    const updatedSpec: EventTriggerSpec = {
      ...spec,
      script: {
        ...spec.script,
        code: targetCode,
        updated_summary: reason,
      },
    };
    const revisionId = await recordAutomationScriptRevision(store, {
      triggerId: id,
      projectId,
      scriptRevision: nextRev,
      previousRevision: currentRev,
      sourceKind: 'rollback',
      status: 'applied',
      script: targetCode,
      previousScript: spec.script.code,
      summary: reason,
      actorId: actor.principal_id,
      nowMs,
    });
    await sql`
      UPDATE project_event_triggers
         SET spec = ${JSON.stringify(updatedSpec)},
             script_revision = ${nextRev},
             revision = revision + 1,
             updated_at = ${nowMs}
       WHERE id = ${id} AND project_id = ${projectId}
    `;
    await store.notifications.notify('dispatch', 'rules');
    store.audit(actor.principal_id, 'event_trigger.script_rolled_back', `${id}: v${currentRev} -> v${nextRev} (rollback to v${targetRev})`, projectId);
    return {
      spec: updatedSpec,
      trigger_id: id,
      previous_script_revision: currentRev,
      script_revision: nextRev,
      rolled_back_to: targetRev,
      revision_id: revisionId,
    };
  });
  const permissionDisplay = await formatRulePermissionDisplayForNotification(store, projectId, outcome.spec);
  const notification = buildScriptSelfHealNotification({
    ruleId: id,
    ruleName: outcome.spec.name,
    projectId,
    mode: 'rollback',
    previousScriptRevision: outcome.previous_script_revision,
    scriptRevision: outcome.script_revision,
    revisionId: outcome.revision_id,
    sourceTaskId: null,
    summary: reason,
    permissionDisplay,
  });
  return {
    trigger_id: outcome.trigger_id,
    previous_script_revision: outcome.previous_script_revision,
    script_revision: outcome.script_revision,
    rolled_back_to: outcome.rolled_back_to,
    revision_id: outcome.revision_id,
    permission_display: permissionDisplay,
    self_heal_notification: notification,
  };
}

/**
 * Approves and applies a retained `propose_only` candidate revision onto the bound script rule.
 */
export async function applyEventTriggerScriptProposal(
  store: Store,
  actor: ActorContext,
  projectId: string,
  args: { id: string; revision_id: string; reason?: string },
  clock: () => number = Date.now,
): Promise<{
  trigger_id: string;
  previous_script_revision: number;
  script_revision: number;
  applied_proposal_id: string;
  revision_id: string;
  permission_display: PermissionGrantDisplay;
  self_heal_notification: AutomationScriptSelfHealNotification;
}> {
  authorize(actor, 'schedules.manage', { project_id: projectId });
  authorize(actor, 'config.write', { project_id: projectId });

  const id = typeof args.id === 'string' ? args.id.trim() : '';
  const proposalId = typeof args.revision_id === 'string' ? args.revision_id.trim() : '';
  if (!id || !proposalId) return fail(400, 'invalid_management_arguments', 'revision_id');

  const outcome = await store.pg.transaction(async sql => {
    const [trigger] = await sql`
      SELECT * FROM project_event_triggers
       WHERE id = ${id} AND project_id = ${projectId}
       FOR UPDATE
    `;
    if (!trigger || trigger.state === 'deleted') return fail(404, 'event_trigger_not_found');
    const spec = JSON.parse(String(trigger.spec)) as EventTriggerSpec;
    if ((trigger.action_mode || spec.action_mode) !== 'script' || !spec.script) {
      return fail(409, 'event_trigger_not_script_mode');
    }
    const [proposal] = await sql`
      SELECT * FROM automation_script_revisions
       WHERE id = ${proposalId} AND trigger_id = ${id} AND project_id = ${projectId}
         AND source_kind = 'proposal' AND status = 'proposed'
       FOR UPDATE
    `;
    if (!proposal) return fail(404, 'script_proposal_not_found');

    const newScript = String(proposal.script);
    const checked = await validateAutomationScript(newScript);
    if (!checked.valid) {
      return fail(400, 'invalid_event_trigger_script', 'script', { reason: checked.reason });
    }

    const currentRev = Number(trigger.script_revision || 1);
    const nextRev = currentRev + 1;
    const nowMs = clock();
    const summary = typeof args.reason === 'string' && args.reason.trim()
      ? args.reason.trim().slice(0, 400)
      : `审批应用候选脚本修订 ${proposalId}：${String(proposal.summary)}`;
    const updatedSpec: EventTriggerSpec = {
      ...spec,
      script: {
        ...spec.script,
        code: newScript,
        updated_summary: summary,
      },
    };
    await sql`UPDATE automation_script_revisions SET status = 'applied' WHERE id = ${proposalId}`;
    const revisionId = await recordAutomationScriptRevision(store, {
      triggerId: id,
      projectId,
      scriptRevision: nextRev,
      previousRevision: currentRev,
      sourceKind: 'manual',
      status: 'applied',
      script: newScript,
      previousScript: spec.script.code,
      summary,
      sourceTaskId: proposal.source_task_id ? String(proposal.source_task_id) : null,
      actorId: actor.principal_id,
      nowMs,
    });
    await sql`
      UPDATE project_event_triggers
         SET spec = ${JSON.stringify(updatedSpec)},
             script_revision = ${nextRev},
             revision = revision + 1,
             updated_at = ${nowMs}
       WHERE id = ${id} AND project_id = ${projectId}
    `;
    await store.notifications.notify('dispatch', 'rules');
    store.audit(actor.principal_id, 'event_trigger.script_proposal_applied', `${id}: ${proposalId} -> v${nextRev}`, projectId);
    return {
      spec: updatedSpec,
      summary,
      sourceTaskId: proposal.source_task_id ? String(proposal.source_task_id) : null,
      nowMs,
      trigger_id: id,
      previous_script_revision: currentRev,
      script_revision: nextRev,
      applied_proposal_id: proposalId,
      revision_id: revisionId,
    };
  });
  const permissionDisplay = await formatRulePermissionDisplayForNotification(store, projectId, outcome.spec);
  const notification = buildScriptSelfHealNotification({
    ruleId: id,
    ruleName: outcome.spec.name,
    projectId,
    mode: 'proposal_applied',
    previousScriptRevision: outcome.previous_script_revision,
    scriptRevision: outcome.script_revision,
    revisionId: outcome.revision_id,
    sourceTaskId: outcome.sourceTaskId,
    summary: outcome.summary,
    permissionDisplay,
  });
  if (outcome.sourceTaskId) {
    await insertTaskLog(store, { id: outcome.sourceTaskId, repository_id: projectId }, JSON.stringify({
      type: 'script_self_heal_notification',
      ...notification,
    }), new Date(outcome.nowMs).toISOString()).catch(() => {});
  }
  return {
    trigger_id: outcome.trigger_id,
    previous_script_revision: outcome.previous_script_revision,
    script_revision: outcome.script_revision,
    applied_proposal_id: outcome.applied_proposal_id,
    revision_id: outcome.revision_id,
    permission_display: permissionDisplay,
    self_heal_notification: notification,
  };
}
