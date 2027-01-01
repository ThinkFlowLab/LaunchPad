import { createHash } from 'node:crypto';
import type { Row, Store } from '../storage/database.js';
import { authorize, type ActorContext } from '../identity/authorization.js';
import { fail, object, randomId, type Json } from '../core/security.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { projectCeiling, type WriteTier } from '../projects/ceiling.js';
import { autoMergePolicy } from '../github/merge-policy.js';
import { DISPATCH_DECIDED_RETENTION_DAYS } from '../dispatch/retention.js';
import { retentionSettings, trajectoryDays } from '../storage/retention.js';
import {
  evaluateDoubleCapPermissions,
  formatPermissionGrantDisplay,
  permissionGrantFromWrites,
  validateGithubPermissionGrant,
  type GithubGrantCapability,
  type GithubPermissionGrant,
} from '../projects/permission-grant.js';
import {
  computeAutomationConfigSnapshotHash,
  ensureBuiltinAutomationRules,
  invalidateProjectRuleSuggestions,
  isWebhookTriggerEvent,
} from './builtin-rules.js';
import {
  assertDoubleCapPermissions,
  normalizeStoredTriggerSpec,
  previewEventTriggerScript,
  resolveEventTriggerActorTier,
} from './service.js';
import {
  previewDispatchAutomationRule,
  saveAutomationRule,
} from './automation-rules.js';
import {
  EVENT_TRIGGER_LIMITS,
  RULE_SUGGESTION_STATUSES,
  type AutomationRuleEventType,
  type AutomationRuleSuggestionView,
  type DispatchRuleAction,
  type EventTriggerActionMode,
  type EventTriggerFilters,
  type EventTriggerView,
  type EventTriggerWebhookPreflight,
  type RuleSuggestionCandidateRule,
  type RuleSuggestionSampleEvent,
  type RuleSuggestionStatus,
} from './types.js';

export const RULE_SUGGESTION_DEFAULTS = {
  window_days: 14,
  min_samples: 10,
  min_consistency_ratio: 0.98,
  dismiss_cooldown_days: 7,
  max_sample_events: 10,
  max_events_scanned: 5000,
  scan_batch_size: 500,
  scan_budget_ms: 5000,
} as const;

const DISMISS_COOLDOWN_MS = RULE_SUGGESTION_DEFAULTS.dismiss_cooldown_days * 86_400_000;
const ALLOWED_SUGGESTION_WRITES = new Set(['review', 'github', 'actions_rerun']);
const EXCLUDED_EVENT_TYPES = new Set([
  'subscription.check',
  'release.manual',
  'schedule.due',
  'pull_request.patrol',
  'development.stopped',
  'development.continuation',
]);
const STATUS_SET = new Set<string>(RULE_SUGGESTION_STATUSES);

function parseJson(raw: unknown, fallback: any = {}): any {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) ?? fallback;
  } catch {
    return fallback;
  }
}

function stableFingerprint(value: unknown): string {
  const norm = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(norm)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, val]) => [k, norm(val)]),
          )
        : v;
  return createHash('sha256').update(JSON.stringify(norm(value))).digest('hex').slice(0, 32);
}

interface ProjectedFacts {
  label: string | null;
  triggerLabel: string | null;
  workflowPath: string | null;
  workflow: string | null;
  objectLabels: unknown[];
  urls: Array<string | null>;
}

function sampleUrlFromProjected(
  urls: readonly (string | null)[],
  repoFullName: string,
  objectType: string | null,
  objectNumber: number | null,
): string | null {
  for (const c of urls) {
    if (typeof c === 'string' && /^https?:\/\//i.test(c.trim())) return c.trim().slice(0, 500);
  }
  if (repoFullName.includes('/') && objectNumber != null && Number.isSafeInteger(objectNumber) && objectNumber >= 1) {
    const kind = objectType === 'pr' ? 'pull' : 'issues';
    return `https://github.com/${repoFullName}/${kind}/${objectNumber}`;
  }
  return null;
}

interface PatternBucketKey {
  eventType: AutomationRuleEventType;
  pattern: EventTriggerFilters;
  patternKey: string;
  specificity: number;
}

function extractPatternBuckets(eventType: AutomationRuleEventType, facts: ProjectedFacts): PatternBucketKey[] {
  const buckets: PatternBucketKey[] = [];
  const seen = new Set<string>();
  const add = (pattern: EventTriggerFilters, specificity: number) => {
    const key = stableFingerprint({ eventType, pattern });
    if (seen.has(key)) return;
    seen.add(key);
    buckets.push({ eventType, pattern, patternKey: key, specificity });
  };

  if (eventType === 'issue.labeled' || eventType === 'pull_request.labeled') {
    const rawLabel = typeof facts.label === 'string'
      ? facts.label.trim()
      : typeof facts.triggerLabel === 'string'
        ? facts.triggerLabel.trim()
        : '';
    if (rawLabel) {
      add({ labels_any: [rawLabel.toLowerCase()] }, 2);
    }
    return buckets;
  }

  if (eventType === 'actions.run_failed') {
    const wf = typeof facts.workflowPath === 'string' && facts.workflowPath.trim()
      ? facts.workflowPath.trim()
      : typeof facts.workflow === 'string' && facts.workflow.trim()
        ? facts.workflow.trim()
        : '';
    if (wf) add({ workflow: wf }, 2);
    add({}, 1);
    return buckets;
  }

  // Issue / PR / review events: mine label-conditioned patterns (high specificity) plus bare event-level pattern.
  const rawLabels = Array.isArray(facts.objectLabels) ? facts.objectLabels : [];
  const labelSet = new Set<string>();
  for (const item of rawLabels) {
    const name = typeof item === 'string' ? item : (item as { name?: unknown } | null)?.name;
    if (typeof name === 'string' && name.trim() && name.trim().length <= 50) {
      labelSet.add(name.trim().toLowerCase());
      if (labelSet.size >= 5) break;
    }
  }
  for (const label of labelSet) {
    add({ labels_any: [label] }, 2);
  }
  add({}, 1);
  return buckets;
}

interface DecisionVariant {
  sig: string;
  isDevelopment: boolean;
  decisionKind: DispatchRuleAction;
  role: string | null;
  writes: string[];
  permissions: GithubPermissionGrant;
}

function classifyDecisionVariant(eventType: string, decision: string, result: Record<string, any>): DecisionVariant | null {
  if (decision === 'ignore') {
    return {
      sig: 'ignore',
      isDevelopment: false,
      decisionKind: 'ignore',
      role: null,
      writes: [],
      permissions: { github_write_tier: 'none', capabilities: [] },
    };
  }
  if (decision === 'continue') {
    return {
      sig: 'continue_active',
      isDevelopment: false,
      decisionKind: 'continue_active',
      role: null,
      writes: [],
      permissions: { github_write_tier: 'none', capabilities: [] },
    };
  }
  if (decision === 'create') {
    const rawWrites = Array.isArray(result?.writes)
      ? result.writes.filter((w: unknown): w is string => typeof w === 'string')
      : [];
    const role = typeof result?.role === 'string' && result.role.trim() ? result.role.trim() : null;
    if (rawWrites.includes('pull_request')) {
      return {
        sig: 'development',
        isDevelopment: true,
        decisionKind: 'create',
        role,
        writes: ['pull_request'],
        permissions: { github_write_tier: 'none', capabilities: ['pull_request'] },
      };
    }
    const writes = [...new Set(rawWrites.filter(w => ALLOWED_SUGGESTION_WRITES.has(w)))].sort();
    const permissions = permissionGrantFromWrites(
      writes,
      null,
      eventType === 'actions.run_failed' ? 'issue' : 'comment',
    );
    return {
      sig: `create:${role ?? ''}:${writes.join(',')}`,
      isDevelopment: false,
      decisionKind: 'create',
      role,
      writes,
      permissions,
    };
  }
  return null;
}

function buildSuggestionName(eventType: string, pattern: EventTriggerFilters, decisionKind: DispatchRuleAction): string {
  const actionLabel = decisionKind === 'ignore'
    ? '自动忽略'
    : decisionKind === 'continue_active' || decisionKind === 'continue'
      ? '自动续接活跃任务'
      : '确定性派发任务';
  const condParts: string[] = [];
  if (pattern.labels_any?.length) condParts.push(`标签 ${pattern.labels_any.join('/')}`);
  if (pattern.workflow) condParts.push(`工作流 ${pattern.workflow}`);
  if (pattern.branch) condParts.push(`分支 ${pattern.branch}`);
  const cond = condParts.length ? `（${condParts.join('，')}）` : '';
  return `建议规则：${actionLabel} ${eventType}${cond}`.slice(0, EVENT_TRIGGER_LIMITS.max_name_length);
}

function activeRuleCoversPattern(
  activeRules: Array<{ event_type: string; spec: Record<string, any> }>,
  eventType: string,
  pattern: EventTriggerFilters,
): boolean {
  for (const rule of activeRules) {
    if (rule.event_type !== eventType) continue;
    if (rule.spec.standing_bypass === true) continue;
    if (rule.spec.action_mode === 'dispatch_ai') continue;
    const filters = rule.spec.filters && typeof rule.spec.filters === 'object' ? rule.spec.filters : {};
    const ruleLabelsAny = Array.isArray(filters.labels_any)
      ? filters.labels_any.map((l: unknown) => String(l).toLowerCase()).sort()
      : [];
    const ruleLabelsNone = Array.isArray(filters.labels_none)
      ? filters.labels_none.map((l: unknown) => String(l).toLowerCase()).sort()
      : [];
    const patLabelsAny = (pattern.labels_any ?? []).map(l => l.toLowerCase()).sort();
    const ruleWf = typeof filters.workflow === 'string' ? filters.workflow.trim().toLowerCase() : '';
    const patWf = typeof pattern.workflow === 'string' ? pattern.workflow.trim().toLowerCase() : '';

    if (
      ruleLabelsNone.length === 0
      && JSON.stringify(ruleLabelsAny) === JSON.stringify(patLabelsAny)
      && ruleWf === patWf
    ) {
      return true;
    }
  }
  return false;
}

export function projectRuleSuggestionRow(
  row: Row,
  policyContext?: {
    ceiling?: ReturnType<typeof projectCeiling>;
    autoMergePolicy?: ReturnType<typeof autoMergePolicy>;
    actorTier?: WriteTier | null;
  },
): AutomationRuleSuggestionView {
  const pattern = parseJson(row.pattern_json, {}) as EventTriggerFilters;
  const suggestedWrites = parseJson(row.suggested_writes_json, []) as string[];
  const suggestedPermissions = parseJson(row.suggested_permissions_json, {
    github_write_tier: 'none',
    capabilities: [],
  }) as GithubPermissionGrant;
  const candidateRule = parseJson(row.candidate_rule_json, {}) as RuleSuggestionCandidateRule;
  const sampleEvents = parseJson(row.sample_events_json, []) as RuleSuggestionSampleEvent[];
  const windowDays = Math.max(1, Number(row.window_days || RULE_SUGGESTION_DEFAULTS.window_days));
  const savedCalls = Number(row.estimated_ai_calls_saved || 0);
  const permissionDisplay = formatPermissionGrantDisplay(suggestedPermissions, {
    ceiling: policyContext?.ceiling,
    autoMergePolicy: policyContext?.autoMergePolicy,
  });
  const doubleCap = policyContext?.ceiling && policyContext?.actorTier
    ? evaluateDoubleCapPermissions(policyContext.ceiling, policyContext.actorTier, suggestedPermissions)
    : undefined;

  return {
    id: String(row.id),
    project_id: String(row.project_id),
    pattern_fingerprint: String(row.pattern_fingerprint),
    status: String(row.status) as RuleSuggestionStatus,
    event_type: String(row.event_type) as AutomationRuleEventType,
    pattern,
    decision_kind: String(row.decision_kind) as DispatchRuleAction,
    suggested_role: row.suggested_role ? String(row.suggested_role) : null,
    suggested_writes: Array.isArray(suggestedWrites) ? suggestedWrites : [],
    suggested_permissions: suggestedPermissions,
    permission_display: permissionDisplay,
    ...(doubleCap ? { double_cap: doubleCap } : {}),
    candidate_rule: candidateRule,
    window_days: windowDays,
    configured_retention_days: row.configured_retention_days != null ? Number(row.configured_retention_days) : null,
    window_start_at: row.window_start_at instanceof Date ? row.window_start_at.toISOString() : String(row.window_start_at || ''),
    window_end_at: row.window_end_at instanceof Date ? row.window_end_at.toISOString() : String(row.window_end_at || ''),
    total_matches: Number(row.total_matches || 0),
    consistent_matches: Number(row.consistent_matches || 0),
    consistency_ratio: Number(row.consistency_ratio || 0),
    estimated_ai_calls_saved: savedCalls,
    estimated_monthly_ai_calls_saved: Math.round((savedCalls * 30) / windowDays),
    sample_events: Array.isArray(sampleEvents) ? sampleEvents : [],
    adopted_rule_id: row.adopted_rule_id ? String(row.adopted_rule_id) : null,
    adopted_by: row.adopted_by ? String(row.adopted_by) : null,
    adopted_at: row.adopted_at ? (row.adopted_at instanceof Date ? row.adopted_at.toISOString() : String(row.adopted_at)) : null,
    dismissed_by: row.dismissed_by ? String(row.dismissed_by) : null,
    dismissed_at: row.dismissed_at ? (row.dismissed_at instanceof Date ? row.dismissed_at.toISOString() : String(row.dismissed_at)) : null,
    dismiss_reason: row.dismiss_reason ? String(row.dismiss_reason) : null,
    cooldown_until_ms: row.cooldown_until_ms != null ? Number(row.cooldown_until_ms) : null,
    expired_reason: row.expired_reason ? String(row.expired_reason) : null,
    expired_at: row.expired_at ? (row.expired_at instanceof Date ? row.expired_at.toISOString() : String(row.expired_at)) : null,
    created_at_ms: Number(row.created_at_ms || 0),
    updated_at_ms: Number(row.updated_at_ms || 0),
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || ''),
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at || ''),
  };
}

export interface MineRuleSuggestionsOptions {
  nowMs?: number;
  windowDays?: number;
  minSamples?: number;
  minConsistency?: number;
  batchSize?: number;
  maxEventsScanned?: number;
  scanBudgetMs?: number;
  monotonicNow?: () => number;
}

export interface MineRuleSuggestionsResult {
  project_id: string;
  window_days: number;
  configured_retention_days: number | null;
  scanned_events: number;
  truncated: boolean;
  created: number;
  updated: number;
  expired: number;
  skipped_cooldown: number;
  skipped_covered: number;
}

/**
 * Pure SQL (0 LLM) offline rule suggestion miner (#422).
 * Scans recent decided AI dispatch history (`model IS NOT NULL AND rule IS NULL`) over `min(14, trajectory_days)`
 * days, groups non-development decisions by `(event_type, pattern, decision/role/writes)`, and generates
 * pending suggestions when `total_matches >= 10` and `consistency_ratio >= 0.98`.
 */
export async function mineProjectRuleSuggestions(
  store: Store,
  projectId: string,
  options: MineRuleSuggestionsOptions = {},
): Promise<MineRuleSuggestionsResult> {
  const nowMs = options.nowMs ?? Date.now();
  const targetWindowDays = options.windowDays ?? RULE_SUGGESTION_DEFAULTS.window_days;
  const minSamples = options.minSamples ?? RULE_SUGGESTION_DEFAULTS.min_samples;
  const minConsistency = options.minConsistency ?? RULE_SUGGESTION_DEFAULTS.min_consistency_ratio;
  const maxEventsScanned = Math.max(
    1,
    Math.min(
      RULE_SUGGESTION_DEFAULTS.max_events_scanned,
      Math.floor(options.maxEventsScanned ?? RULE_SUGGESTION_DEFAULTS.max_events_scanned),
    ),
  );
  const batchSize = Math.max(
    1,
    Math.min(
      maxEventsScanned,
      Math.floor(options.batchSize ?? RULE_SUGGESTION_DEFAULTS.scan_batch_size),
    ),
  );
  const rawScanBudgetMs = options.scanBudgetMs ?? RULE_SUGGESTION_DEFAULTS.scan_budget_ms;
  const scanBudgetMs = Number.isFinite(rawScanBudgetMs)
    ? Math.max(0, Math.floor(rawScanBudgetMs))
    : RULE_SUGGESTION_DEFAULTS.scan_budget_ms;
  const monotonicNow = options.monotonicNow ?? (() => performance.now());

  const configuredRetentionDays = trajectoryDays(retentionSettings(store), projectId);
  const effectiveRetentionDays = configuredRetentionDays !== null
    ? Math.min(DISPATCH_DECIDED_RETENTION_DAYS, configuredRetentionDays)
    : DISPATCH_DECIDED_RETENTION_DAYS;
  const windowDays = Math.max(1, Math.min(targetWindowDays, effectiveRetentionDays));
  const windowEndIso = new Date(nowMs).toISOString();
  const windowStartIso = new Date(nowMs - windowDays * 86_400_000).toISOString();

  await ensureBuiltinAutomationRules(store, projectId, { nowMs });

  const sql = store.pg.sql;
  const [activeRuleRows, configSnapshotHash] = await Promise.all([
    sql`
      SELECT event_type, spec
        FROM project_event_triggers
       WHERE project_id = ${projectId}
         AND state = 'active'
    `,
    computeAutomationConfigSnapshotHash(store, projectId),
  ]);

  const activeRules = activeRuleRows.map(r => ({
    event_type: String(r.event_type),
    spec: parseJson(r.spec, {}),
  }));
  const repoFullName = String(store.directory.project(projectId)?.full_name ?? projectId);

  type BucketAccumulator = {
    meta: PatternBucketKey;
    total: number;
    byVariant: Map<string, { variant: DecisionVariant; count: number; samples: RuleSuggestionSampleEvent[] }>;
  };

  const buckets = new Map<string, BucketAccumulator>();
  let scannedEvents = 0;
  let truncated = false;
  let cursorSortAt: string | null = null;
  let cursorSeq: number | null = null;
  const scanStartedAtMs = monotonicNow();

  // Keyset-paginated projection scan: extracts only the small `facts`/`result` fields needed by bucket/sample
  // derivation in PostgreSQL so 5,000 full `facts` blobs are never transferred or JSON-parsed in Node.js at once.
  // Fetch `limit + 1` rows per batch to detect with certainty whether additional matching rows remain beyond
  // either the wall-clock budget or the `maxEventsScanned` cap.
  while (scannedEvents < maxEventsScanned) {
    const remaining = maxEventsScanned - scannedEvents;
    const limit = Math.min(batchSize, remaining);
    const fetchLimit = limit + 1;
    const rawRows: Row[] = cursorSortAt === null || cursorSeq === null
      ? await sql`
          WITH page AS (
            SELECT id, seq, type, object_type, object_number, summary, decision, reason, model, result, facts,
                   created_at, decided_at, COALESCE(decided_at, created_at) AS sort_at
              FROM dispatch_events
             WHERE repository_id = ${projectId}
               AND state = 'decided'
               AND model IS NOT NULL
               AND btrim(model) <> ''
               AND rule IS NULL
               AND decision IN ('ignore', 'create', 'continue')
               AND type <> 'subscription.check'
               AND COALESCE(decided_at, created_at) >= ${windowStartIso}
               AND COALESCE(decided_at, created_at) <= ${windowEndIso}
             ORDER BY COALESCE(decided_at, created_at) DESC, seq DESC
             LIMIT ${fetchLimit}
          )
          SELECT p.id,
                 p.seq,
                 p.type,
                 p.object_type,
                 p.object_number,
                 left(p.summary, 200) AS summary,
                 p.decision,
                 left(COALESCE(p.reason, ''), 300) AS reason,
                 p.model,
                 p.created_at,
                 p.decided_at,
                 p.sort_at,
                 CASE WHEN jsonb_typeof(j.r) = 'object' AND jsonb_typeof(j.r -> 'role') = 'string' THEN j.r ->> 'role' END AS result_role,
                 CASE WHEN jsonb_typeof(j.r) = 'object' AND jsonb_typeof(j.r -> 'writes') = 'array' THEN j.r -> 'writes' END AS result_writes,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f -> 'label') = 'string' THEN j.f ->> 'label' END AS fact_label,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f #> '{trigger,label}') = 'string' THEN j.f #>> '{trigger,label}' END AS fact_trigger_label,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f #> '{run,workflow_path}') = 'string' THEN j.f #>> '{run,workflow_path}' END AS fact_workflow_path,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f #> '{run,workflow}') = 'string' THEN j.f #>> '{run,workflow}' END AS fact_workflow,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f #> '{object,labels}') = 'array' THEN j.f #> '{object,labels}' END AS fact_object_labels,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f #> '{object,url}') = 'string' THEN left(j.f #>> '{object,url}', 512) END AS fact_object_url,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f #> '{trigger,url}') = 'string' THEN left(j.f #>> '{trigger,url}', 512) END AS fact_trigger_url,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f #> '{run,url}') = 'string' THEN left(j.f #>> '{run,url}', 512) END AS fact_run_url,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f -> 'html_url') = 'string' THEN left(j.f ->> 'html_url', 512) END AS fact_html_url
            FROM page p
            CROSS JOIN LATERAL (
              SELECT CASE WHEN p.facts IS NOT NULL AND pg_input_is_valid(p.facts, 'jsonb') THEN p.facts::jsonb END AS f,
                     CASE WHEN p.decision = 'create' AND p.result IS NOT NULL AND pg_input_is_valid(p.result, 'jsonb') THEN p.result::jsonb END AS r
            ) j
        `
      : await sql`
          WITH page AS (
            SELECT id, seq, type, object_type, object_number, summary, decision, reason, model, result, facts,
                   created_at, decided_at, COALESCE(decided_at, created_at) AS sort_at
              FROM dispatch_events
             WHERE repository_id = ${projectId}
               AND state = 'decided'
               AND model IS NOT NULL
               AND btrim(model) <> ''
               AND rule IS NULL
               AND decision IN ('ignore', 'create', 'continue')
               AND type <> 'subscription.check'
               AND COALESCE(decided_at, created_at) >= ${windowStartIso}
               AND COALESCE(decided_at, created_at) <= ${cursorSortAt}
               AND (COALESCE(decided_at, created_at), seq) < (${cursorSortAt}, ${cursorSeq})
             ORDER BY COALESCE(decided_at, created_at) DESC, seq DESC
             LIMIT ${fetchLimit}
          )
          SELECT p.id,
                 p.seq,
                 p.type,
                 p.object_type,
                 p.object_number,
                 left(p.summary, 200) AS summary,
                 p.decision,
                 left(COALESCE(p.reason, ''), 300) AS reason,
                 p.model,
                 p.created_at,
                 p.decided_at,
                 p.sort_at,
                 CASE WHEN jsonb_typeof(j.r) = 'object' AND jsonb_typeof(j.r -> 'role') = 'string' THEN j.r ->> 'role' END AS result_role,
                 CASE WHEN jsonb_typeof(j.r) = 'object' AND jsonb_typeof(j.r -> 'writes') = 'array' THEN j.r -> 'writes' END AS result_writes,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f -> 'label') = 'string' THEN j.f ->> 'label' END AS fact_label,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f #> '{trigger,label}') = 'string' THEN j.f #>> '{trigger,label}' END AS fact_trigger_label,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f #> '{run,workflow_path}') = 'string' THEN j.f #>> '{run,workflow_path}' END AS fact_workflow_path,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f #> '{run,workflow}') = 'string' THEN j.f #>> '{run,workflow}' END AS fact_workflow,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f #> '{object,labels}') = 'array' THEN j.f #> '{object,labels}' END AS fact_object_labels,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f #> '{object,url}') = 'string' THEN left(j.f #>> '{object,url}', 512) END AS fact_object_url,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f #> '{trigger,url}') = 'string' THEN left(j.f #>> '{trigger,url}', 512) END AS fact_trigger_url,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f #> '{run,url}') = 'string' THEN left(j.f #>> '{run,url}', 512) END AS fact_run_url,
                 CASE WHEN jsonb_typeof(j.f) = 'object' AND jsonb_typeof(j.f -> 'html_url') = 'string' THEN left(j.f ->> 'html_url', 512) END AS fact_html_url
            FROM page p
            CROSS JOIN LATERAL (
              SELECT CASE WHEN p.facts IS NOT NULL AND pg_input_is_valid(p.facts, 'jsonb') THEN p.facts::jsonb END AS f,
                     CASE WHEN p.decision = 'create' AND p.result IS NOT NULL AND pg_input_is_valid(p.result, 'jsonb') THEN p.result::jsonb END AS r
            ) j
        `;
    if (!rawRows.length) break;
    const hasMore = rawRows.length > limit;
    const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
    scannedEvents += pageRows.length;

    for (const row of pageRows) {
      const eventType = String(row.type) as AutomationRuleEventType;
      if (EXCLUDED_EVENT_TYPES.has(eventType)) continue;
      const decision = String(row.decision || '');
      const resultObj: Record<string, unknown> = {
        ...(typeof row.result_role === 'string' ? { role: row.result_role } : {}),
        ...(row.result_writes != null ? { writes: parseJson(row.result_writes, []) } : {}),
      };
      const variant = classifyDecisionVariant(eventType, decision, resultObj);
      if (!variant) continue;

      const projectedFacts: ProjectedFacts = {
        label: typeof row.fact_label === 'string' ? row.fact_label : null,
        triggerLabel: typeof row.fact_trigger_label === 'string' ? row.fact_trigger_label : null,
        workflowPath: typeof row.fact_workflow_path === 'string' ? row.fact_workflow_path : null,
        workflow: typeof row.fact_workflow === 'string' ? row.fact_workflow : null,
        objectLabels: row.fact_object_labels != null ? parseJson(row.fact_object_labels, []) : [],
        urls: [
          typeof row.fact_object_url === 'string' ? row.fact_object_url : null,
          typeof row.fact_trigger_url === 'string' ? row.fact_trigger_url : null,
          typeof row.fact_run_url === 'string' ? row.fact_run_url : null,
          typeof row.fact_html_url === 'string' ? row.fact_html_url : null,
        ],
      };

      const sample: RuleSuggestionSampleEvent = {
        event_id: String(row.id),
        event_type: eventType,
        object_type: row.object_type ? String(row.object_type) : null,
        object_number: row.object_number != null ? Number(row.object_number) : null,
        summary: String(row.summary || '').slice(0, 200),
        decision,
        reason: String(row.reason || '').slice(0, 300),
        model: String(row.model || ''),
        url: sampleUrlFromProjected(
          projectedFacts.urls,
          repoFullName,
          row.object_type ? String(row.object_type) : null,
          row.object_number != null ? Number(row.object_number) : null,
        ),
        created_at: String(row.created_at || ''),
        decided_at: row.decided_at ? String(row.decided_at) : null,
      };

      for (const bucketKey of extractPatternBuckets(eventType, projectedFacts)) {
        let acc = buckets.get(bucketKey.patternKey);
        if (!acc) {
          acc = { meta: bucketKey, total: 0, byVariant: new Map() };
          buckets.set(bucketKey.patternKey, acc);
        }
        acc.total++;
        let entry = acc.byVariant.get(variant.sig);
        if (!entry) {
          entry = { variant, count: 0, samples: [] };
          acc.byVariant.set(variant.sig, entry);
        }
        entry.count++;
        if (entry.samples.length < RULE_SUGGESTION_DEFAULTS.max_sample_events) {
          entry.samples.push(sample);
        }
      }
    }

    const last = pageRows[pageRows.length - 1]!;
    cursorSortAt = String(last.sort_at);
    cursorSeq = Number(last.seq);
    if (!hasMore) break;
    if (scannedEvents >= maxEventsScanned || monotonicNow() - scanStartedAtMs >= scanBudgetMs) {
      truncated = true;
      break;
    }
  }

  // An incomplete scan cut off by either the wall-clock budget or the row cap while more matching rows exist
  // is not authoritative: never overwrite suggestion metrics or expire valid pending suggestions from partial data.
  if (truncated) {
    return {
      project_id: projectId,
      window_days: windowDays,
      configured_retention_days: configuredRetentionDays,
      scanned_events: scannedEvents,
      truncated: true,
      created: 0,
      updated: 0,
      expired: 0,
      skipped_cooldown: 0,
      skipped_covered: 0,
    };
  }

  // Sort more specific patterns first; suppress redundant bare event-level suggestion if a specific pattern
  // already accounts for all samples of the same (event_type, decision).
  const qualified: Array<{
    meta: PatternBucketKey;
    total: number;
    consistent: number;
    ratio: number;
    variant: DecisionVariant;
    samples: RuleSuggestionSampleEvent[];
    fingerprint: string;
  }> = [];

  for (const acc of buckets.values()) {
    if (acc.total < minSamples) continue;
    let best: { variant: DecisionVariant; count: number; samples: RuleSuggestionSampleEvent[] } | null = null;
    for (const entry of acc.byVariant.values()) {
      if (entry.variant.isDevelopment) continue;
      if (!best || entry.count > best.count) best = entry;
    }
    if (!best) continue;
    const ratio = best.count / acc.total;
    if (ratio < minConsistency) continue;
    const fingerprint = stableFingerprint({
      event_type: acc.meta.eventType,
      pattern: acc.meta.pattern,
      decision_kind: best.variant.decisionKind,
      role: best.variant.role,
      writes: best.variant.writes,
    });
    qualified.push({
      meta: acc.meta,
      total: acc.total,
      consistent: best.count,
      ratio,
      variant: best.variant,
      samples: best.samples,
      fingerprint,
    });
  }

  qualified.sort((a, b) => (b.meta.specificity - a.meta.specificity) || (b.consistent - a.consistent));

  // Deduplicate redundant bare `{}` pattern when every sample is already captured by a specific label/workflow pattern.
  const coveredSpecificByEvent = new Map<string, number>();
  const finalCandidates = qualified.filter(item => {
    const key = `${item.meta.eventType}:${item.variant.sig}`;
    if (item.meta.specificity >= 2) {
      coveredSpecificByEvent.set(key, (coveredSpecificByEvent.get(key) ?? 0) + item.consistent);
      return true;
    }
    const covered = coveredSpecificByEvent.get(key) ?? 0;
    return covered < item.consistent;
  });

  let created = 0;
  let updated = 0;
  let skippedCooldown = 0;
  let skippedCovered = 0;
  const liveFingerprints = new Set<string>();

  for (const item of finalCandidates) {
    if (activeRuleCoversPattern(activeRules, item.meta.eventType, item.meta.pattern)) {
      skippedCovered++;
      continue;
    }

    const [cooled] = await sql`
      SELECT id
        FROM automation_rule_suggestions
       WHERE project_id = ${projectId}
         AND pattern_fingerprint = ${item.fingerprint}
         AND status = 'dismissed'
         AND cooldown_until_ms IS NOT NULL
         AND cooldown_until_ms > ${nowMs}
       LIMIT 1
    `;
    if (cooled) {
      skippedCooldown++;
      continue;
    }

    const pct = Math.round(item.ratio * 1000) / 10;
    const actionMode: EventTriggerActionMode = item.variant.decisionKind === 'ignore' ? 'ignore' : 'task';
    const candidateRule: RuleSuggestionCandidateRule = {
      name: buildSuggestionName(item.meta.eventType, item.meta.pattern, item.variant.decisionKind),
      event: item.meta.eventType,
      priority: EVENT_TRIGGER_LIMITS.suggested_rule_priority,
      action_mode: actionMode,
      dispatch_action: item.variant.decisionKind,
      filters: item.meta.pattern,
      filter_script: null,
      permissions: item.variant.permissions,
      role: item.variant.role,
      writes: item.variant.writes,
      reason: `离线规则建议：近 ${windowDays} 天命中 ${item.total} 次，${pct}% 一致决策为 ${item.variant.decisionKind}（预计可节省 ${item.consistent} 次 AI 分派调用）。`,
    };

    liveFingerprints.add(item.fingerprint);
    const [existingPending] = await sql`
      SELECT id
        FROM automation_rule_suggestions
       WHERE project_id = ${projectId}
         AND pattern_fingerprint = ${item.fingerprint}
         AND status = 'pending'
       LIMIT 1
    `;
    if (existingPending) {
      await sql`
        UPDATE automation_rule_suggestions
           SET pattern_json = ${JSON.stringify(item.meta.pattern)},
               suggested_role = ${item.variant.role},
               suggested_writes_json = ${JSON.stringify(item.variant.writes)},
               suggested_permissions_json = ${JSON.stringify(item.variant.permissions)},
               candidate_rule_json = ${JSON.stringify(candidateRule)},
               window_days = ${windowDays},
               configured_retention_days = ${configuredRetentionDays},
               window_start_at = ${windowStartIso}::timestamptz,
               window_end_at = ${windowEndIso}::timestamptz,
               total_matches = ${item.total},
               consistent_matches = ${item.consistent},
               consistency_ratio = ${item.ratio},
               estimated_ai_calls_saved = ${item.consistent},
               sample_events_json = ${JSON.stringify(item.samples)},
               config_snapshot_hash = ${configSnapshotHash},
               updated_at_ms = ${nowMs},
               updated_at = ${windowEndIso}::timestamptz
         WHERE id = ${String(existingPending.id)}
      `;
      updated++;
    } else {
      const id = `ars_${randomId().slice(0, 16)}`;
      await sql`
        INSERT INTO automation_rule_suggestions (
          id, project_id, pattern_fingerprint, status, event_type, pattern_json,
          decision_kind, suggested_role, suggested_writes_json, suggested_permissions_json,
          candidate_rule_json, window_days, configured_retention_days, window_start_at, window_end_at,
          total_matches, consistent_matches, consistency_ratio, estimated_ai_calls_saved,
          sample_events_json, config_snapshot_hash, created_at_ms, updated_at_ms, created_at, updated_at
        ) VALUES (
          ${id}, ${projectId}, ${item.fingerprint}, 'pending', ${item.meta.eventType},
          ${JSON.stringify(item.meta.pattern)}, ${item.variant.decisionKind}, ${item.variant.role},
          ${JSON.stringify(item.variant.writes)}, ${JSON.stringify(item.variant.permissions)},
          ${JSON.stringify(candidateRule)}, ${windowDays}, ${configuredRetentionDays},
          ${windowStartIso}::timestamptz, ${windowEndIso}::timestamptz,
          ${item.total}, ${item.consistent}, ${item.ratio}, ${item.consistent},
          ${JSON.stringify(item.samples)}, ${configSnapshotHash},
          ${nowMs}, ${nowMs}, ${windowEndIso}::timestamptz, ${windowEndIso}::timestamptz
        )
      `;
      created++;
    }
  }

  // Expire any stale pending suggestion whose pattern no longer qualifies or is now covered by an active rule.
  const stalePending = await sql`
    SELECT id, pattern_fingerprint
      FROM automation_rule_suggestions
     WHERE project_id = ${projectId}
       AND status = 'pending'
  `;
  let expired = 0;
  for (const row of stalePending) {
    if (liveFingerprints.has(String(row.pattern_fingerprint))) continue;
    await sql`
      UPDATE automation_rule_suggestions
         SET status = 'expired',
             expired_reason = 'pattern_no_longer_qualifies',
             expired_at = ${windowEndIso}::timestamptz,
             updated_at_ms = ${nowMs},
             updated_at = ${windowEndIso}::timestamptz
       WHERE id = ${String(row.id)}
         AND status = 'pending'
    `;
    expired++;
  }

  return {
    project_id: projectId,
    window_days: windowDays,
    configured_retention_days: configuredRetentionDays,
    scanned_events: scannedEvents,
    truncated: false,
    created,
    updated,
    expired,
    skipped_cooldown: skippedCooldown,
    skipped_covered: skippedCovered,
  };
}

export async function listRuleSuggestions(
  store: Store,
  projectId: string,
  options: {
    status?: string;
    eventType?: string;
    refresh?: boolean;
    offset?: number;
    limit?: number;
    nowMs?: number;
    actorTier?: WriteTier | null;
  } = {},
): Promise<{
  suggestions: AutomationRuleSuggestionView[];
  total: number;
  next_offset: number | null;
  pending_count: number;
  window_days: number;
  configured_retention_days: number | null;
  project_capability_ceiling: string;
  actor_write_tier: WriteTier | null;
  mining_summary?: MineRuleSuggestionsResult;
}> {
  let miningSummary: MineRuleSuggestionsResult | undefined;
  if (options.refresh) {
    miningSummary = await mineProjectRuleSuggestions(store, projectId, { nowMs: options.nowMs });
  }
  const statusFilter = options.status && (options.status === 'all' || STATUS_SET.has(options.status))
    ? options.status
    : 'pending';
  const offset = typeof options.offset === 'number' && Number.isSafeInteger(options.offset) && options.offset >= 0 ? options.offset : 0;
  const limit = typeof options.limit === 'number' && Number.isSafeInteger(options.limit) && options.limit >= 1
    ? Math.min(options.limit, 100)
    : 30;

  const sql = store.pg.sql;
  const [policy, rows, [pendingRow]] = await Promise.all([
    readPolicy(store, projectId),
    sql`
      SELECT *
        FROM automation_rule_suggestions
       WHERE project_id = ${projectId}
         ${statusFilter !== 'all' ? sql`AND status = ${statusFilter}` : sql``}
         ${options.eventType ? sql`AND event_type = ${options.eventType}` : sql``}
       ORDER BY estimated_ai_calls_saved DESC, updated_at_ms DESC, id DESC
    `,
    sql`
      SELECT count(*)::int AS count
        FROM automation_rule_suggestions
       WHERE project_id = ${projectId}
         AND status = 'pending'
    `,
  ]);
  const ceiling = projectCeiling(store, projectId, policy);
  const policyContext = {
    ceiling,
    autoMergePolicy: autoMergePolicy(store, projectId, policy ?? {}),
    actorTier: options.actorTier ?? null,
  };
  const total = rows.length;
  const page = rows.slice(offset, offset + limit).map(r => projectRuleSuggestionRow(r, policyContext));
  const configuredRetentionDays = trajectoryDays(retentionSettings(store), projectId);
  const effectiveRetentionDays = configuredRetentionDays !== null
    ? Math.min(DISPATCH_DECIDED_RETENTION_DAYS, configuredRetentionDays)
    : DISPATCH_DECIDED_RETENTION_DAYS;
  const windowDays = Math.max(1, Math.min(RULE_SUGGESTION_DEFAULTS.window_days, effectiveRetentionDays));

  return {
    suggestions: page,
    total,
    next_offset: offset + page.length < total ? offset + page.length : null,
    pending_count: Number(pendingRow?.count ?? 0),
    window_days: windowDays,
    configured_retention_days: configuredRetentionDays,
    project_capability_ceiling: ceiling,
    actor_write_tier: options.actorTier ?? null,
    ...(miningSummary ? { mining_summary: miningSummary } : {}),
  };
}

export async function getRuleSuggestion(
  store: Store,
  projectId: string,
  suggestionId: string,
  options: { actorTier?: WriteTier | null } = {},
): Promise<{
  suggestion: AutomationRuleSuggestionView;
  adoptable: boolean;
  stale_reason: string | null;
  project_capability_ceiling: string;
  actor_write_tier: WriteTier | null;
}> {
  const [row] = await store.pg.sql`
    SELECT *
      FROM automation_rule_suggestions
     WHERE id = ${suggestionId}
       AND project_id = ${projectId}
     LIMIT 1
  `;
  if (!row) return fail(404, 'rule_suggestion_not_found');

  const [policy, currentHash] = await Promise.all([
    readPolicy(store, projectId),
    computeAutomationConfigSnapshotHash(store, projectId),
  ]);
  const ceiling = projectCeiling(store, projectId, policy);
  const view = projectRuleSuggestionRow(row, {
    ceiling,
    autoMergePolicy: autoMergePolicy(store, projectId, policy ?? {}),
    actorTier: options.actorTier ?? null,
  });
  let staleReason: string | null = null;
  if (view.status !== 'pending') {
    staleReason = view.status === 'adopted'
      ? '该规则建议已采纳并转正。'
      : view.status === 'dismissed'
        ? '该规则建议已被驳回。'
        : `该规则建议已失效（${view.expired_reason ?? 'config_changed'}）。`;
  } else if (String(row.config_snapshot_hash) !== currentHash) {
    staleReason = '项目规则或策略在生成此建议后已变更，请刷新建议后再评估采纳。';
  }
  const doubleCapBlocked = view.double_cap ? !view.double_cap.allowed : false;
  return {
    suggestion: view,
    adoptable: staleReason === null && !doubleCapBlocked,
    stale_reason: staleReason ?? view.double_cap?.reason_zh ?? null,
    project_capability_ceiling: ceiling,
    actor_write_tier: options.actorTier ?? null,
  };
}

/**
 * Adopts a pending offline rule suggestion into a live unified automation rule (#422).
 * Supports optional human/assistant tweaks (`overrides`), enforces double-cap permission checks,
 * mandatory 7-day zero-LLM dry-run verification, and atomic row-locked anti-duplicate adoption.
 */
export async function adoptRuleSuggestion(
  store: Store,
  actor: ActorContext,
  projectId: string,
  rawArgs: unknown,
  clock: () => number = Date.now,
  options: { callerTier?: WriteTier | null; githubUrl?: string } = {},
): Promise<{
  suggestion: AutomationRuleSuggestionView;
  rule: EventTriggerView;
  permission_display: EventTriggerView['permission_display'];
  dry_run: Json;
  preflight: EventTriggerWebhookPreflight;
}> {
  authorize(actor, 'config.write', { project_id: projectId });
  const args = object(rawArgs);
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id) fail(400, 'invalid_management_arguments', 'id');

  const [row] = await store.pg.sql`
    SELECT *
      FROM automation_rule_suggestions
     WHERE id = ${id}
       AND project_id = ${projectId}
     LIMIT 1
  `;
  if (!row) return fail(404, 'rule_suggestion_not_found');
  if (row.status === 'adopted') return fail(409, 'rule_suggestion_already_adopted');
  if (row.status !== 'pending') return fail(409, 'rule_suggestion_not_pending', undefined, { status: row.status });

  const currentHash = await computeAutomationConfigSnapshotHash(store, projectId);
  if (String(row.config_snapshot_hash) !== currentHash) {
    const nowMs = clock();
    await store.pg.sql`
      UPDATE automation_rule_suggestions
         SET status = 'expired',
             expired_reason = 'config_snapshot_changed',
             expired_at = ${new Date(nowMs).toISOString()}::timestamptz,
             updated_at_ms = ${nowMs},
             updated_at = ${new Date(nowMs).toISOString()}::timestamptz
       WHERE id = ${id} AND status = 'pending'
    `;
    return fail(409, 'rule_suggestion_expired', undefined, {
      message: '项目规则或策略已变更，该离线建议已自动失效，请重新刷新建议后再采纳。',
    });
  }

  const candidate = parseJson(row.candidate_rule_json, {}) as RuleSuggestionCandidateRule;
  const overrides = args.overrides !== undefined && args.overrides !== null
    ? object(args.overrides)
    : {};

  // Merge candidate defaults with human/assistant overrides.
  const event = String(candidate.event || row.event_type) as AutomationRuleEventType;
  if (overrides.event !== undefined && String(overrides.event).trim() !== event) {
    fail(400, 'rule_suggestion_event_immutable', 'overrides.event');
  }

  const mergedActionMode = (overrides.action_mode !== undefined
    ? String(overrides.action_mode).trim().toLowerCase()
    : candidate.action_mode ?? 'ignore') as EventTriggerActionMode;
  const mergedDispatchAction = overrides.dispatch_action !== undefined
    ? String(overrides.dispatch_action).trim()
    : candidate.dispatch_action;
  const mergedFilters = overrides.filters !== undefined ? overrides.filters : candidate.filters;
  const mergedFilterScript = overrides.filter_script !== undefined ? overrides.filter_script : candidate.filter_script;
  const mergedName = overrides.name !== undefined ? overrides.name : candidate.name;
  const mergedPriority = overrides.priority !== undefined ? overrides.priority : candidate.priority;
  const mergedEnabled = overrides.enabled !== undefined ? Boolean(overrides.enabled) : true;
  const mergedReason = overrides.reason !== undefined ? overrides.reason : candidate.reason;
  const mergedRole = overrides.role !== undefined ? overrides.role : candidate.role;
  const mergedScript = overrides.script !== undefined ? overrides.script : undefined;
  const mergedTask = overrides.task !== undefined ? overrides.task : undefined;
  const mergedGuardrails = overrides.guardrails !== undefined ? overrides.guardrails : undefined;

  // Reject any attempt to smuggle pull_request development via rule suggestion adoption.
  const rawOverridesPerms = overrides.permissions !== undefined
    ? overrides.permissions
    : candidate.permissions;
  const allowedCaps: readonly GithubGrantCapability[] = mergedActionMode === 'script'
    ? ['workflow_dispatch', 'board_data']
    : mergedActionMode === 'task'
      ? ['review', 'actions_rerun']
      : [];
  if (rawOverridesPerms && typeof rawOverridesPerms === 'object' && Array.isArray((rawOverridesPerms as any).capabilities)
    && (rawOverridesPerms as any).capabilities.includes('pull_request')) {
    fail(400, 'standing_rule_development', 'overrides.permissions.capabilities', {
      message: '离线规则建议转正不允许授予 pull_request 自动开发权限。',
    });
  }
  const mergedPermissions: GithubPermissionGrant = mergedActionMode === 'ignore' || mergedActionMode === 'dispatch_ai'
    ? { github_write_tier: 'none', capabilities: [] }
    : validateGithubPermissionGrant(rawOverridesPerms, 'overrides.permissions', { allowedCapabilities: allowedCaps });

  // Double-cap permission enforcement BEFORE running dry-run or mutating state.
  const [policy, actorTier] = await Promise.all([
    readPolicy(store, projectId),
    resolveEventTriggerActorTier(store, actor, projectId, { callerTier: options.callerTier }),
  ]);
  assertDoubleCapPermissions(store, projectId, policy, actorTier, mergedPermissions, 'overrides.permissions');

  // Mandatory 7-day dry-run verification (zero LLM).
  const dryRun = isWebhookTriggerEvent(event)
    ? await previewEventTriggerScript(
        store,
        projectId,
        {
          event,
          action_mode: mergedActionMode,
          filters: mergedFilters,
          filter_script: mergedFilterScript,
          script: mergedScript,
          permissions: mergedPermissions,
          name: mergedName,
        },
        clock,
        { githubUrl: options.githubUrl },
      )
    : await previewDispatchAutomationRule(
        store,
        projectId,
        {
          event,
          action_mode: mergedActionMode,
          filters: mergedFilters,
          filter_script: mergedFilterScript,
          script: mergedScript,
          permissions: mergedPermissions,
          name: typeof mergedName === 'string' ? mergedName : undefined,
        },
        clock,
        { githubUrl: options.githubUrl },
      );

  const filterErrs = Number((dryRun as any)?.script_counts?.error ?? 0);
  const actionScriptErrs = Number((dryRun as any)?.action_script_counts?.error ?? 0);
  if (filterErrs > 0 || actionScriptErrs > 0) {
    fail(400, 'rule_dry_run_failed', 'overrides', {
      message: `7 天历史干跑校验未通过（filter_script 错误 ${filterErrs} 次，确定性脚本错误 ${actionScriptErrs} 次），已阻止转正。`,
      dry_run: dryRun,
    });
  }

  // Anti-duplicate race protection: lock suggestion row atomically before creating the rule.
  const nowMs = clock();
  const nowIso = new Date(nowMs).toISOString();
  const locked = await store.pg.transaction(async sql => {
    const [cur] = await sql`
      SELECT status, config_snapshot_hash
        FROM automation_rule_suggestions
       WHERE id = ${id}
         AND project_id = ${projectId}
       FOR UPDATE
    `;
    if (!cur) return fail(404, 'rule_suggestion_not_found');
    if (cur.status === 'adopted') return fail(409, 'rule_suggestion_already_adopted');
    if (cur.status !== 'pending') return fail(409, 'rule_suggestion_not_pending');
    const [dupRule] = await sql`
      SELECT id FROM project_event_triggers
       WHERE project_id = ${projectId}
         AND source_suggestion_id = ${id}
         AND state <> 'deleted'
       LIMIT 1
    `;
    if (dupRule) return fail(409, 'rule_suggestion_already_adopted');
    // Claim atomically by transitioning status to 'adopted' in this lock transaction;
    // rule creation commits next inside the same transaction flow or rolls back on failure.
    await sql`
      UPDATE automation_rule_suggestions
         SET status = 'adopted',
             adopted_by = ${actor.principal_id},
             adopted_at = ${nowIso}::timestamptz,
             updated_at_ms = ${nowMs},
             updated_at = ${nowIso}::timestamptz
       WHERE id = ${id} AND project_id = ${projectId}
    `;
    return true;
  });
  if (!locked) return fail(409, 'rule_suggestion_not_pending');

  let saved: { rule: EventTriggerView; trigger: EventTriggerView; preflight: EventTriggerWebhookPreflight };
  try {
    saved = await saveAutomationRule(
      store,
      actor,
      projectId,
      {
        name: mergedName,
        event,
        enabled: mergedEnabled,
        priority: mergedPriority,
        action_mode: mergedActionMode,
        ...(mergedDispatchAction ? { dispatch_action: mergedDispatchAction } : {}),
        filters: mergedFilters,
        ...(mergedFilterScript !== undefined ? { filter_script: mergedFilterScript } : {}),
        permissions: mergedPermissions,
        ...(mergedRole ? { role: mergedRole } : {}),
        reason: mergedReason,
        ...(mergedScript ? { script: mergedScript } : {}),
        ...(mergedTask ? { task: mergedTask } : {}),
        ...(mergedGuardrails ? { guardrails: mergedGuardrails } : {}),
        ...(overrides.stop_on_match !== undefined ? { stop_on_match: Boolean(overrides.stop_on_match) } : {}),
      },
      clock,
      {
        callerTier: options.callerTier,
        ruleOrigin: 'suggested',
        sourceSuggestionId: id,
        skipInvalidate: true,
        allowDevelopmentCapability: false,
      },
    );
  } catch (error) {
    // Revert claimed suggestion status if rule creation failed.
    await store.pg.sql`
      UPDATE automation_rule_suggestions
         SET status = 'pending',
             adopted_by = NULL,
             adopted_at = NULL,
             updated_at_ms = ${clock()}
       WHERE id = ${id} AND project_id = ${projectId} AND adopted_rule_id IS NULL
    `.catch(() => {});
    throw error;
  }

  await store.pg.sql`
    UPDATE automation_rule_suggestions
       SET adopted_rule_id = ${saved.rule.id},
           updated_at_ms = ${nowMs},
           updated_at = ${nowIso}::timestamptz
     WHERE id = ${id} AND project_id = ${projectId}
  `;
  await invalidateProjectRuleSuggestions(store, projectId, 'peer_suggestion_adopted', {
    excludeId: id,
    eventType: event,
    nowMs,
  });
  store.audit(
    actor.principal_id,
    'rule_suggestion.adopted',
    `${id} -> ${saved.rule.id}:${event}:${saved.rule.action_mode}:${saved.rule.github_write_tier}`,
    projectId,
  );

  const [updatedRow] = await store.pg.sql`SELECT * FROM automation_rule_suggestions WHERE id = ${id}`;
  const suggestionView = projectRuleSuggestionRow(updatedRow!, {
    ceiling: projectCeiling(store, projectId, policy),
    autoMergePolicy: autoMergePolicy(store, projectId, policy ?? {}),
  });
  return {
    suggestion: suggestionView,
    rule: saved.rule,
    permission_display: saved.rule.permission_display,
    dry_run: dryRun,
    preflight: saved.preflight,
  };
}

/**
 * Dismisses a pending offline rule suggestion and establishes a 7-day cooldown
 * for `(project_id, pattern_fingerprint)` so the background miner does not re-propose it immediately.
 */
export async function dismissRuleSuggestion(
  store: Store,
  actor: ActorContext,
  projectId: string,
  rawArgs: unknown,
  clock: () => number = Date.now,
): Promise<{
  suggestion: AutomationRuleSuggestionView;
  cooldown_days: number;
  cooldown_until_ms: number;
}> {
  authorize(actor, 'config.write', { project_id: projectId });
  const args = object(rawArgs);
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id) fail(400, 'invalid_management_arguments', 'id');
  const reason = typeof args.reason === 'string' && args.reason.trim()
    ? args.reason.trim().slice(0, 500)
    : null;

  const nowMs = clock();
  const nowIso = new Date(nowMs).toISOString();
  const cooldownUntilMs = nowMs + DISMISS_COOLDOWN_MS;

  const updated = await store.pg.transaction(async sql => {
    const [cur] = await sql`
      SELECT *
        FROM automation_rule_suggestions
       WHERE id = ${id}
         AND project_id = ${projectId}
       FOR UPDATE
    `;
    if (!cur) return fail(404, 'rule_suggestion_not_found');
    if (cur.status !== 'pending') {
      return fail(409, 'rule_suggestion_not_pending', undefined, { status: cur.status });
    }
    const [row] = await sql`
      UPDATE automation_rule_suggestions
         SET status = 'dismissed',
             dismissed_by = ${actor.principal_id},
             dismissed_at = ${nowIso}::timestamptz,
             dismiss_reason = ${reason},
             cooldown_until_ms = ${cooldownUntilMs},
             updated_at_ms = ${nowMs},
             updated_at = ${nowIso}::timestamptz
       WHERE id = ${id}
         AND project_id = ${projectId}
       RETURNING *
    `;
    return row!;
  });

  store.audit(actor.principal_id, 'rule_suggestion.dismissed', `${id}:${String(updated.event_type)}`, projectId);
  const policy = await readPolicy(store, projectId);
  const suggestion = projectRuleSuggestionRow(updated, {
    ceiling: projectCeiling(store, projectId, policy),
    autoMergePolicy: autoMergePolicy(store, projectId, policy ?? {}),
  });
  return {
    suggestion,
    cooldown_days: RULE_SUGGESTION_DEFAULTS.dismiss_cooldown_days,
    cooldown_until_ms: cooldownUntilMs,
  };
}
