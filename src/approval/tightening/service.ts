import type { Store, Row } from '../../storage/database.js';
import { fail, randomId, type Json } from '../../core/security.js';
import { lockProjectConfiguration } from '../../projects/repo/configuration.js';
import { readApprovalPolicy } from '../storage.js';
import { createEvalSet } from '../../eval/service.js';
import { oldSql } from '../../db/old-sql.js';
import { evalChecks } from '../../eval/scoring.js';
import {
  EVAL_TASK_TITLE_MAX,
  evalTaskKey,
  toEvalTaskSummary,
  type EvalTaskSummary,
} from '../../eval/storage.js';
import {
  buildOutcomeEvalContext,
  buildOutcomeEvalExpected,
  buildOutcomeEvalPrompt,
  type OutcomeMiningCandidate,
} from '../../eval/outcome-miner.js';
import { appendPlatformEvent } from '../../events/feed.js';
import { GitHub, revokeInstallationToken } from '../../github/client.js';
import { Redactor } from '../../agent/common.js';
import {
  applyTighteningOverlay,
  evaluatePromotionGate,
  evaluateTighteningTrigger,
  escapeWithinHorizon,
  isLowHumanPath,
  nextTighteningStep,
  tighteningAlertBody,
} from './policy.js';
import {
  APPROVAL_TIGHTENING_DEFAULTS,
  CONFIRMED_ESCAPE_CONFIDENCES,
  ESCAPE_OUTCOME_KINDS,
  type EscapeAttribution,
  type EscapeCandidateView,
  type TighteningAction,
  type TighteningOverlay,
  type TighteningTriggerInfo,
} from './types.js';
import {
  jsonArray,
  listEscapeCandidates,
  listTighteningEvents,
  listTighteningObservations,
  listTighteningStates,
  parseOverlay,
  readEscapeCandidate,
  readTighteningState,
  readTrackedCommentTarget,
} from './storage.js';

const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const isoValue = (value: unknown): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};

interface LoadedPr {
  pr_number: number;
  title: string;
  base_ref: string;
  head_ref: string;
  head_sha: string | null;
  merge_commit_sha: string | null;
  merged_at: string;
  merged_ms: number;
  changed_files: number | null;
  additions: number | null;
  deletions: number | null;
  latest_ai_review_verdict: string | null;
  low_human: boolean;
  risk_types: string[];
  escapes: EscapeAttribution[];
  outcome_kinds: string[];
  is_escape: boolean;
}

interface LoadedAttribution {
  target_pr_number: number;
  outcome_kind: string;
  confidence: string;
  evidence_type: string;
  evidence_ref: string;
  detected_at: string;
}

function matchedForRisk(prs: LoadedPr[], riskTypeId: string, sinceMs: number, untilMs: number): LoadedPr[] {
  return prs.filter(pr => pr.low_human && pr.risk_types.includes(riskTypeId) && pr.merged_ms >= sinceMs && pr.merged_ms <= untilMs);
}

async function loadPrs(store: Store, repositoryId: string, fromIso: string, toIso: string): Promise<LoadedPr[]> {
  const rows = await store.pg.sql`
    SELECT pr_number, title, base_ref, head_ref, head_sha, merge_commit_sha, merged_at,
      changed_files, additions, deletions, human_approvals_count, policy_required_humans,
      human_participants_tier, policy_risk_types, latest_ai_review_verdict
    FROM pr_lifecycle_metrics
    WHERE repository_id=${repositoryId} AND state='merged' AND target_is_default_branch=1
      AND merged_at >= ${fromIso} AND merged_at <= ${toIso}
    ORDER BY merged_at ASC, pr_number ASC`;
  return rows.map(row => {
    const mergedAt = isoValue(row.merged_at) ?? '';
    return {
      pr_number: Number(row.pr_number),
      title: String(row.title ?? ''),
      base_ref: String(row.base_ref ?? ''),
      head_ref: String(row.head_ref ?? ''),
      head_sha: row.head_sha ? String(row.head_sha) : null,
      merge_commit_sha: row.merge_commit_sha ? String(row.merge_commit_sha) : null,
      merged_at: mergedAt,
      merged_ms: Date.parse(mergedAt),
      changed_files: row.changed_files == null ? null : Number(row.changed_files),
      additions: row.additions == null ? null : Number(row.additions),
      deletions: row.deletions == null ? null : Number(row.deletions),
      latest_ai_review_verdict: row.latest_ai_review_verdict == null ? null : String(row.latest_ai_review_verdict),
      low_human: isLowHumanPath({
        human_approvals_count: row.human_approvals_count == null ? null : Number(row.human_approvals_count),
        policy_required_humans: row.policy_required_humans == null ? null : Number(row.policy_required_humans),
        human_participants_tier: row.human_participants_tier == null ? null : String(row.human_participants_tier),
      }),
      risk_types: jsonArray(row.policy_risk_types).map(String),
      escapes: [],
      outcome_kinds: [],
      is_escape: false,
    };
  });
}

async function loadAttributions(store: Store, repositoryId: string, fromIso: string): Promise<LoadedAttribution[]> {
  const kinds = [...ESCAPE_OUTCOME_KINDS];
  const confidences = [...CONFIRMED_ESCAPE_CONFIDENCES];
  const rows = await store.pg.sql`
    SELECT target_pr_number, outcome_kind, confidence, evidence_type, evidence_ref, detected_at
    FROM pr_outcome_attributions
    WHERE repository_id=${repositoryId}
      AND confidence = ANY(${confidences}::text[])
      AND outcome_kind = ANY(${kinds}::text[])
      AND detected_at >= ${fromIso}`;
  return rows.map(row => ({
    target_pr_number: Number(row.target_pr_number),
    outcome_kind: String(row.outcome_kind),
    confidence: String(row.confidence),
    evidence_type: String(row.evidence_type),
    evidence_ref: String(row.evidence_ref),
    detected_at: isoValue(row.detected_at) ?? '',
  }));
}

function attachEscapes(prs: LoadedPr[], attributions: LoadedAttribution[]): void {
  const byPr = new Map<number, LoadedPr>();
  for (const pr of prs) byPr.set(pr.pr_number, pr);
  for (const attr of attributions) {
    const pr = byPr.get(attr.target_pr_number);
    if (!pr || !escapeWithinHorizon(pr.merged_at, attr.detected_at)) continue;
    if (pr.escapes.some(existing => existing.evidence_type === attr.evidence_type && existing.evidence_ref === attr.evidence_ref && existing.outcome_kind === attr.outcome_kind)) continue;
    pr.escapes.push({
      outcome_kind: attr.outcome_kind,
      confidence: attr.confidence,
      evidence_type: attr.evidence_type,
      evidence_ref: attr.evidence_ref,
      detected_at: attr.detected_at,
    });
    if (!pr.outcome_kinds.includes(attr.outcome_kind)) pr.outcome_kinds.push(attr.outcome_kind);
    pr.is_escape = true;
  }
}

async function countLowHumanForRisk(store: Store, repositoryId: string, riskTypeId: string, sinceIso: string, untilIso: string): Promise<number> {
  const prs = await loadPrs(store, repositoryId, sinceIso, untilIso);
  return prs.filter(pr => pr.low_human && pr.risk_types.includes(riskTypeId)).length;
}

export interface InspectionResult {
  repository_id: string;
  inspected_at: string;
  risk_types: Array<{
    risk_type_id: string;
    mode: 'shadow' | 'enforced';
    triggered: boolean;
    trigger_reasons: string[];
    action: TighteningAction;
    overlay: TighteningOverlay | null;
    matched_prs: number;
  }>;
  queued_escapes: number;
}

export interface InspectionOptions {
  now?: Date;
  githubApiUrl?: string;
}

interface PendingCommentAlert {
  riskTypeId: string;
  action: Exclude<TighteningAction, 'none'>;
  mode: 'shadow' | 'enforced';
  trigger: TighteningTriggerInfo;
  overlay: TighteningOverlay;
}

async function emitAlertEvent(sql: Store['pg']['sql'], input: {
  repositoryId: string;
  riskTypeId: string;
  eventId: number;
  mode: 'shadow' | 'enforced';
  action: Exclude<TighteningAction, 'none'>;
  trigger: TighteningTriggerInfo;
  overlay: TighteningOverlay;
  nowMs: number;
}): Promise<void> {
  const incident = `approval:${input.repositoryId}:${input.riskTypeId}:${input.eventId}`;
  const payload = JSON.stringify({
    repository_id: input.repositoryId,
    risk_type_id: input.riskTypeId,
    mode: input.mode,
    action: input.action,
    reasons: input.trigger.reasons,
    window: {
      merged: input.trigger.window_merged,
      escapes: input.trigger.window_escapes,
      rate: input.trigger.window_rate,
    },
    baseline: {
      merged: input.trigger.baseline_merged,
      escapes: input.trigger.baseline_escapes,
      rate: input.trigger.baseline_rate,
    },
    threshold_rate: input.trigger.threshold_rate,
    nightly_consecutive_failures: input.trigger.nightly_consecutive_failures,
    overlay: input.overlay,
  });
  const eventKey = `approval:${input.repositoryId}:${input.eventId}`;
  await appendPlatformEvent(sql, {
    event_key: eventKey,
    project_id: input.repositoryId,
    event_type: 'approval.tightened',
    dedup_key: eventKey,
    incident,
    payload,
    created_at: input.nowMs,
  });
}

async function postTrackedComment(store: Store, repositoryId: string, issueNumber: number, body: string, apiUrl?: string): Promise<void> {
  const [repo] = await store.pg.sql`
    SELECT r.*, a.type AS alert_account_type
    FROM repositories r JOIN accounts a ON a.id=r.account_id WHERE r.id=${repositoryId}`;
  if (!repo) throw new Error('repository_not_found');
  if (repo.alert_account_type !== 'github_app') throw new Error('github_app_required');
  const redactor = new Redactor();
  const api = apiUrl || process.env.BOT_GITHUB_API_URL || 'https://api.github.com';
  const github = new GitHub(store, { ...repo, type: repo.alert_account_type } as Row, redactor, async () => {}, api);
  try {
    await github.connect(false, { issues: 'write' }, undefined, false);
    await github.request('POST', github.path(`/issues/${issueNumber}/comments`), { body });
  } finally {
    if (github.token) await revokeInstallationToken(api, github.token).catch(() => false);
  }
}

async function deliverAlertComments(
  store: Store,
  repositoryId: string,
  alerts: PendingCommentAlert[],
  options: InspectionOptions,
): Promise<void> {
  if (!alerts.length) return;
  const target = await readTrackedCommentTarget(store, repositoryId);
  if (!target) return;
  const [repo] = await store.pg.sql`SELECT full_name FROM repositories WHERE id=${repositoryId}`;
  const repositoryFullName = repo?.full_name ? String(repo.full_name) : undefined;
  for (const alert of alerts) {
    const body = tighteningAlertBody({
      repositoryFullName,
      riskTypeId: alert.riskTypeId,
      action: alert.action,
      mode: alert.mode,
      trigger: alert.trigger,
      overlay: alert.overlay,
    });
    try {
      await postTrackedComment(store, repositoryId, target, body, options.githubApiUrl);
      store.audit('system', 'approval.tightening.comment_posted', `${repositoryId}:${alert.riskTypeId}->#${target}`, repositoryId);
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 200) : 'comment_failed';
      store.audit('system', 'approval.tightening.comment_failed', `${repositoryId}:${alert.riskTypeId}->#${target}:${reason}`, repositoryId);
    }
  }
}

/**
 * Daily quality inspection for one repository: computes per-risk-type window/baseline metrics, advances the shadow
 * tightening ladder one step when a trigger fires (never lowers), emits audit + notification event, and queues escaped
 * low-human PRs for maintainer labeling. Shadow records are never enforced until a human promotion passes the gate.
 */
export async function runQualityInspection(store: Store, repositoryId: string, options: InspectionOptions = {}): Promise<InspectionResult> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = iso(nowMs);
  const stored = await readApprovalPolicy(store, repositoryId);
  const riskTypes = stored.policy.risk_types;
  const existingStates = await listTighteningStates(store, repositoryId);
  const existingMap = new Map(existingStates.map(state => [state.risk_type_id, state]));
  let earliestShadow = nowMs - (APPROVAL_TIGHTENING_DEFAULTS.windowDays + APPROVAL_TIGHTENING_DEFAULTS.baselineDays) * DAY_MS;
  for (const state of existingStates) {
    const parsed = Date.parse(state.shadow_since);
    if (Number.isFinite(parsed)) earliestShadow = Math.min(earliestShadow, parsed);
  }
  const loadStartIso = iso(Math.min(earliestShadow, nowMs - (APPROVAL_TIGHTENING_DEFAULTS.windowDays + APPROVAL_TIGHTENING_DEFAULTS.baselineDays) * DAY_MS));
  const prs = await loadPrs(store, repositoryId, loadStartIso, nowIso);
  const attributions = await loadAttributions(store, repositoryId, loadStartIso);
  attachEscapes(prs, attributions);
  const [nightlyRow] = await store.pg.sql`SELECT coalesce(max(consecutive_failures), 0)::int AS n FROM repository_nightly_health
    WHERE repository_id=${repositoryId} AND enabled=1`;
  const nightlyConsecutive = Number(nightlyRow?.n ?? 0);

  const windowStartMs = nowMs - APPROVAL_TIGHTENING_DEFAULTS.windowDays * DAY_MS;
  const baselineStartMs = windowStartMs - APPROVAL_TIGHTENING_DEFAULTS.baselineDays * DAY_MS;

  const result = await store.pg.transaction(async () => {
    const sql = store.pg.sql;
    await lockProjectConfiguration(sql, repositoryId);
    const riskResults: InspectionResult['risk_types'] = [];
    const alerts: PendingCommentAlert[] = [];
    for (const rt of riskTypes) {
      await sql`INSERT INTO approval_tightening_state(repository_id, risk_type_id, shadow_since, created_at, updated_at)
        VALUES(${repositoryId}, ${rt.id}, ${nowIso}, ${nowIso}, ${nowIso}) ON CONFLICT (repository_id, risk_type_id) DO NOTHING`;
      const [row] = await sql`SELECT * FROM approval_tightening_state WHERE repository_id=${repositoryId} AND risk_type_id=${rt.id} FOR UPDATE`;
      if (!row) continue;
      const mode: 'shadow' | 'enforced' = row.mode === 'enforced' ? 'enforced' : 'shadow';
      const shadowSince = isoValue(row.shadow_since) ?? nowIso;
      const currentOverlay = parseOverlay(row.overlay);
      const shadowSinceMs = Date.parse(shadowSince);
      const matchedAll = matchedForRisk(prs, rt.id, Number.isFinite(shadowSinceMs) ? shadowSinceMs : nowMs, nowMs);
      const matchedPrs = matchedAll.length;
      const windowPrs = matchedForRisk(prs, rt.id, windowStartMs, nowMs);
      const baselinePrs = matchedForRisk(prs, rt.id, baselineStartMs, windowStartMs - 1);
      const trigger = evaluateTighteningTrigger({
        windowMerged: windowPrs.length,
        baselineMerged: baselinePrs.length,
        windowEscapes: windowPrs.filter(pr => pr.is_escape).length,
        baselineEscapes: baselinePrs.filter(pr => pr.is_escape).length,
        nightlyConsecutiveFailures: nightlyConsecutive,
      });
      const step = trigger.triggered
        ? nextTighteningStep(rt, currentOverlay)
        : { overlay: currentOverlay, action: 'none' as const, changed: false };
      const action: TighteningAction = trigger.triggered ? step.action : 'none';
      const nextOverlay = step.changed ? step.overlay : currentOverlay;
      const aiGreenEscapes = windowPrs.filter(pr => pr.is_escape && ['clean', 'suggestions_only'].includes(pr.latest_ai_review_verdict ?? '')).length;

      await sql`UPDATE approval_tightening_state SET
        overlay=${nextOverlay ? JSON.stringify(nextOverlay) : null}::text::jsonb,
        matched_prs=${matchedPrs},
        last_evaluated_at=${nowIso},
        last_trigger=${JSON.stringify(trigger)}::text::jsonb,
        updated_at=${nowIso}
        WHERE repository_id=${repositoryId} AND risk_type_id=${rt.id}`;
      await sql`INSERT INTO approval_tightening_observations(
          repository_id, risk_type_id, observed_at, window_start, window_end, baseline_start, baseline_end,
          window_merged, baseline_merged, window_escapes, baseline_escapes, window_rate, baseline_rate,
          nightly_consecutive_failures, triggered, trigger_reasons, action, details)
        VALUES(${repositoryId}, ${rt.id}, ${nowIso}, ${iso(windowStartMs)}, ${nowIso}, ${iso(baselineStartMs)}, ${iso(windowStartMs - 1)},
          ${trigger.window_merged}, ${trigger.baseline_merged}, ${trigger.window_escapes}, ${trigger.baseline_escapes},
          ${trigger.window_rate}, ${trigger.baseline_rate}, ${nightlyConsecutive}, ${trigger.triggered ? 1 : 0},
          ${JSON.stringify(trigger.reasons)}::text::jsonb, ${action},
          ${JSON.stringify({ shadow_since: shadowSince, matched_prs: matchedPrs, ai_green_escapes: aiGreenEscapes, threshold_rate: trigger.threshold_rate })}::text::jsonb)`;

      if (action !== 'none' && nextOverlay) {
        const [event] = await sql`INSERT INTO approval_tightening_events(repository_id, risk_type_id, kind, actor_id, reason, from_state, to_state, created_at)
          VALUES(${repositoryId}, ${rt.id}, 'tightened', 'system', ${trigger.reasons.join(',')},
            ${JSON.stringify({ mode, overlay: currentOverlay })}::text::jsonb,
            ${JSON.stringify({ mode, overlay: nextOverlay })}::text::jsonb, ${nowIso})
          RETURNING id`;
        const eventId = Number(event?.id ?? 0);
        store.audit('system', action === 'manual_merge' ? 'approval.tightening.manual_merge' : 'approval.tightening.tightened',
          `${repositoryId}:${rt.id}:${trigger.reasons.join(',')}`, repositoryId);
        await emitAlertEvent(sql, {
          repositoryId,
          riskTypeId: rt.id,
          eventId,
          mode,
          action,
          trigger,
          overlay: nextOverlay,
          nowMs,
        });
        alerts.push({ riskTypeId: rt.id, action, mode, trigger, overlay: nextOverlay });
      }
      riskResults.push({
        risk_type_id: rt.id,
        mode,
        triggered: trigger.triggered,
        trigger_reasons: trigger.reasons,
        action,
        overlay: nextOverlay,
        matched_prs: matchedPrs,
      });
    }

    // Queue escaped low-human PRs from the last 30 days for maintainer labeling (never auto-confirmed).
    let queuedEscapes = 0;
    const queueStartMs = nowMs - APPROVAL_TIGHTENING_DEFAULTS.escapeHorizonDays * DAY_MS;
    for (const pr of prs) {
      if (!pr.low_human || !pr.is_escape || pr.merged_ms < queueStartMs || pr.merged_ms > nowMs) continue;
      const inserted = await sql`INSERT INTO approval_escape_candidates(
          id, repository_id, pr_number, title, base_ref, head_ref, head_sha, merge_commit_sha, merged_at,
          changed_files, additions, deletions, outcome_kinds, attributions, status, detected_at, created_at)
        VALUES(${'escapecand_' + randomId().slice(0, 20)}, ${repositoryId}, ${pr.pr_number}, ${pr.title}, ${pr.base_ref}, ${pr.head_ref},
          ${pr.head_sha}, ${pr.merge_commit_sha}, ${pr.merged_at}, ${pr.changed_files}, ${pr.additions}, ${pr.deletions},
          ${JSON.stringify(pr.outcome_kinds)}::text::jsonb, ${JSON.stringify(pr.escapes)}::text::jsonb, 'pending', ${nowIso}, ${nowIso})
        ON CONFLICT (repository_id, pr_number) DO NOTHING RETURNING id`;
      if (inserted.length) {
        queuedEscapes++;
        store.audit('system', 'approval.escape_candidate.queued', `${repositoryId}#${pr.pr_number}`, repositoryId);
      }
    }
    return { riskResults, queuedEscapes, alerts };
  });

  await deliverAlertComments(store, repositoryId, result.alerts, options);
  return {
    repository_id: repositoryId,
    inspected_at: nowIso,
    risk_types: result.riskResults,
    queued_escapes: result.queuedEscapes,
  };
}

/** Explicit human promotion of one (repo, risk type) from shadow to enforced; gate is hard-coded. */
export async function promoteTightening(
  store: Store,
  repositoryId: string,
  riskTypeId: string,
  actorId: string,
  options: { now?: Date; reason?: string } = {},
): Promise<ReturnType<typeof readTighteningState> extends Promise<infer T> ? T : never> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  await store.pg.transaction(async () => {
    const sql = store.pg.sql;
    await lockProjectConfiguration(sql, repositoryId);
    const [row] = await sql`SELECT * FROM approval_tightening_state WHERE repository_id=${repositoryId} AND risk_type_id=${riskTypeId} FOR UPDATE`;
    if (!row) return fail(404, 'approval_tightening_not_found');
    const state = await readTighteningState(store, repositoryId, riskTypeId);
    if (!state) return fail(404, 'approval_tightening_not_found');
    const matchedPrs = await countLowHumanForRisk(store, repositoryId, riskTypeId, state.shadow_since, nowIso);
    const gate = evaluatePromotionGate({
      mode: state.mode,
      shadowSince: state.shadow_since,
      now: nowIso,
      matchedPrs,
      falseTighteningEvents: state.false_tightening_events,
      overrideEvents: state.override_events,
      hasTightening: !!state.overlay,
    });
    if (!gate.allowed) {
      return fail(409, 'approval_tightening_promotion_gate', undefined, {
        reasons: gate.reasons,
        metrics: gate.metrics,
      } as unknown as Json);
    }
    await sql`UPDATE approval_tightening_state SET mode='enforced', matched_prs=${matchedPrs}, promoted_at=${nowIso},
      promoted_by=${actorId}, updated_at=${nowIso} WHERE repository_id=${repositoryId} AND risk_type_id=${riskTypeId}`;
    const reason = typeof options.reason === 'string' && options.reason.trim() ? options.reason.trim().slice(0, 500) : 'human promotion after shadow gate';
    await sql`INSERT INTO approval_tightening_events(repository_id, risk_type_id, kind, actor_id, reason, from_state, to_state, created_at)
      VALUES(${repositoryId}, ${riskTypeId}, 'promoted', ${actorId}, ${reason},
        ${JSON.stringify({ mode: 'shadow', overlay: state.overlay })}::text::jsonb,
        ${JSON.stringify({ mode: 'enforced', overlay: state.overlay })}::text::jsonb, ${nowIso})`;
    store.audit(actorId, 'approval.tightening.promoted', `${repositoryId}:${riskTypeId}`, repositoryId);
  });
  return readTighteningState(store, repositoryId, riskTypeId);
}

/** Manual reset/loosen with a required written reason: clears the overlay, returns to shadow, and audits. */
export async function overrideTightening(
  store: Store,
  repositoryId: string,
  riskTypeId: string,
  actorId: string,
  rawReason: unknown,
  options: { now?: Date } = {},
): Promise<ReturnType<typeof readTighteningState> extends Promise<infer T> ? T : never> {
  if (typeof rawReason !== 'string' || !rawReason.trim()) {
    return fail(400, 'approval_tightening_reason_required', 'reason');
  }
  const reason = rawReason.trim();
  if (reason.length > 500) return fail(400, 'approval_tightening_reason_too_long', 'reason');
  const nowIso = (options.now ?? new Date()).toISOString();
  await store.pg.transaction(async () => {
    const sql = store.pg.sql;
    await lockProjectConfiguration(sql, repositoryId);
    const [row] = await sql`SELECT * FROM approval_tightening_state WHERE repository_id=${repositoryId} AND risk_type_id=${riskTypeId} FOR UPDATE`;
    if (!row) return fail(404, 'approval_tightening_not_found');
    const state = await readTighteningState(store, repositoryId, riskTypeId);
    if (!state) return fail(404, 'approval_tightening_not_found');
    const falseEvents = state.false_tightening_events + 1;
    const overrideEvents = state.override_events + 1;
    await sql`UPDATE approval_tightening_state SET mode='shadow', overlay=NULL, shadow_since=${nowIso}, matched_prs=0,
      false_tightening_events=${falseEvents}, override_events=${overrideEvents}, updated_at=${nowIso}
      WHERE repository_id=${repositoryId} AND risk_type_id=${riskTypeId}`;
    await sql`INSERT INTO approval_tightening_events(repository_id, risk_type_id, kind, actor_id, reason, from_state, to_state, created_at)
      VALUES(${repositoryId}, ${riskTypeId}, 'overridden', ${actorId}, ${reason},
        ${JSON.stringify({ mode: state.mode, overlay: state.overlay })}::text::jsonb,
        ${JSON.stringify({ mode: 'shadow', overlay: null })}::text::jsonb, ${nowIso})`;
    store.audit(actorId, 'approval.tightening.overridden', `${repositoryId}:${riskTypeId}:${reason.slice(0, 120)}`, repositoryId);
  });
  return readTighteningState(store, repositoryId, riskTypeId);
}

async function ensureEscapeSet(store: Store, repositoryId: string, repoFullName: string, requestedSetId: unknown, actorId: string): Promise<{ id: string; created: boolean }> {
  if (requestedSetId !== undefined && requestedSetId !== null) {
    if (typeof requestedSetId !== 'string' || !requestedSetId.trim()) return fail(400, 'eval_invalid_set', 'set_id');
    const [set] = await store.pg.sql`SELECT id, repository_id FROM eval_sets WHERE id=${requestedSetId.trim()}`;
    if (!set) return fail(404, 'eval_set_not_found', 'set_id');
    if (String(set.repository_id) !== repositoryId) return fail(409, 'eval_repository_mismatch');
    return { id: String(set.id), created: false };
  }
  const name = '逃逸回归评测集';
  const [existing] = await store.pg.sql`SELECT id FROM eval_sets WHERE repository_id=${repositoryId} AND name=${name} ORDER BY created_at ASC, id ASC LIMIT 1`;
  if (existing) return { id: String(existing.id), created: false };
  const created = await createEvalSet(store, {
    repository_id: repositoryId,
    name,
    description: `由 S2 逃逸样本队列确认后创建的长期回归题集（${repoFullName}）。`,
  }, actorId);
  return { id: created.id, created: true };
}

export interface EscapeConfirmationResult {
  candidate: EscapeCandidateView;
  task: EvalTaskSummary;
  set_id: string;
  already_existing: boolean;
}

/** Maintainer confirmation: materializes one outcome_escape eval task (split test, source outcome_escape) and audits. */
export async function confirmEscapeCandidate(
  store: Store,
  repositoryId: string,
  candidateId: string,
  actorId: string,
  input: { set_id?: unknown; reason?: unknown; split?: unknown } = {},
  options: { now?: Date } = {},
): Promise<EscapeConfirmationResult> {
  const nowIso = (options.now ?? new Date()).toISOString();
  const candidate = await readEscapeCandidate(store, repositoryId, candidateId);
  if (!candidate) return fail(404, 'approval_escape_candidate_not_found');
  if (candidate.status !== 'pending') return fail(409, 'approval_escape_candidate_resolved');
  const [repo] = await store.pg.sql`SELECT id, full_name FROM repositories WHERE id=${repositoryId}`;
  if (!repo) return fail(404, 'repository_not_found');
  const set = await ensureEscapeSet(store, repositoryId, String(repo.full_name), input.set_id, actorId);
  const split = input.split === undefined ? 'test' : String(input.split);
  if (!['train', 'validation', 'test'].includes(split)) return fail(400, 'eval_invalid_split', 'split');
  const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 500) : '';

  const result = await store.pg.transaction(async () => {
    const db = oldSql(store.pg);
    await db.get('SELECT id FROM eval_sets WHERE id=? AND repository_id=? FOR UPDATE', set.id, repositoryId);
    const [locked] = await store.pg.sql`SELECT * FROM approval_escape_candidates WHERE repository_id=${repositoryId} AND id=${candidateId} FOR UPDATE`;
    if (!locked) return fail(404, 'approval_escape_candidate_not_found');
    if (String(locked.status) !== 'pending') return fail(409, 'approval_escape_candidate_resolved');
    const item: OutcomeMiningCandidate = {
      pr_number: Number(locked.pr_number),
      title: String(locked.title ?? ''),
      base_ref: String(locked.base_ref ?? ''),
      head_ref: String(locked.head_ref ?? ''),
      head_sha: locked.head_sha == null ? null : String(locked.head_sha),
      merge_commit_sha: locked.merge_commit_sha == null ? null : String(locked.merge_commit_sha),
      merged_at: isoValue(locked.merged_at) ?? '',
      changed_files: locked.changed_files == null ? null : Number(locked.changed_files),
      additions: locked.additions == null ? null : Number(locked.additions),
      deletions: locked.deletions == null ? null : Number(locked.deletions),
      ground_truth: 'fault',
      outcome_kinds: jsonArray(locked.outcome_kinds).map(String),
      attributions: jsonArray(locked.attributions).map((raw) => {
        const attr = raw as Record<string, unknown>;
        return {
          outcome_kind: String(attr.outcome_kind ?? ''),
          confidence: String(attr.confidence ?? ''),
          evidence_type: String(attr.evidence_type ?? ''),
          evidence_ref: String(attr.evidence_ref ?? ''),
          detected_at: String(attr.detected_at ?? ''),
        };
      }),
    };
    const prompt = buildOutcomeEvalPrompt(String(repo.full_name), item);
    const taskKey = evalTaskKey(prompt);
    const sourceRef = `pr_outcome:${repositoryId}#${item.pr_number}`;
    const existing = await db.get('SELECT * FROM eval_tasks WHERE set_id=? AND (task_key=? OR source_ref=?)', set.id, taskKey, sourceRef);
    let taskId: string;
    let existingTask = false;
    if (existing) {
      taskId = String(existing.id);
      existingTask = true;
    } else {
      taskId = 'evaltask_' + randomId().slice(0, 24);
      const context = buildOutcomeEvalContext(repositoryId, String(repo.full_name), item);
      const expected = buildOutcomeEvalExpected(item);
      evalChecks(expected.checks);
      const rawTitle = `PR #${item.pr_number}: ${item.title || 'Pull Request'}`;
      const tags = ['outcome-mining', 'fault', 'escape-queue', ...item.outcome_kinds.map(kind => `outcome:${kind}`)].slice(0, 20);
      await db.run(
        `INSERT INTO eval_tasks(
           id, set_id, repository_id, split, task_key, title, prompt, context, expected,
           source, source_ref, tags, status, created_at, created_by
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'outcome_escape', ?, ?, 'active', ?, ?)`,
        taskId,
        set.id,
        repositoryId,
        split,
        taskKey,
        rawTitle.slice(0, EVAL_TASK_TITLE_MAX),
        prompt,
        JSON.stringify(context),
        JSON.stringify(expected),
        sourceRef,
        JSON.stringify(tags),
        nowIso,
        actorId,
      );
    }
    await store.pg.sql`UPDATE approval_escape_candidates SET status='confirmed', resolved_by=${actorId}, resolved_at=${nowIso},
      reason=${reason}, eval_set_id=${set.id}, eval_task_id=${taskId}
      WHERE repository_id=${repositoryId} AND id=${candidateId}`;
    store.audit(actorId, 'approval.escape_candidate.confirmed', `${candidateId}:${taskId}${existingTask ? ':existing' : ''}`, repositoryId);
    const taskRow = await db.get('SELECT * FROM eval_tasks WHERE id=?', taskId);
    return { task: toEvalTaskSummary(taskRow!), existingTask };
  });
  const updated = await readEscapeCandidate(store, repositoryId, candidateId);
  return {
    candidate: updated!,
    task: result.task,
    set_id: set.id,
    already_existing: result.existingTask,
  };
}

export async function dismissEscapeCandidate(
  store: Store,
  repositoryId: string,
  candidateId: string,
  actorId: string,
  rawReason: unknown,
  options: { now?: Date } = {},
): Promise<EscapeCandidateView> {
  const reason = typeof rawReason === 'string' ? rawReason.trim().slice(0, 500) : '';
  const nowIso = (options.now ?? new Date()).toISOString();
  await store.pg.transaction(async () => {
    const [locked] = await store.pg.sql`SELECT * FROM approval_escape_candidates WHERE repository_id=${repositoryId} AND id=${candidateId} FOR UPDATE`;
    if (!locked) return fail(404, 'approval_escape_candidate_not_found');
    if (String(locked.status) !== 'pending') return fail(409, 'approval_escape_candidate_resolved');
    await store.pg.sql`UPDATE approval_escape_candidates SET status='dismissed', resolved_by=${actorId}, resolved_at=${nowIso},
      reason=${reason} WHERE repository_id=${repositoryId} AND id=${candidateId}`;
    store.audit(actorId, 'approval.escape_candidate.dismissed', `${candidateId}:${reason.slice(0, 120)}`, repositoryId);
  });
  return (await readEscapeCandidate(store, repositoryId, candidateId))!;
}

export async function setTrackedCommentTarget(
  store: Store,
  repositoryId: string,
  rawTarget: unknown,
  actorId: string,
): Promise<{ tracked_comment_issue: number | null }> {
  let target: number | null = null;
  if (rawTarget !== null && rawTarget !== undefined) {
    if (typeof rawTarget !== 'number' || !Number.isSafeInteger(rawTarget) || rawTarget < 1) {
      return fail(400, 'approval_tightening_invalid_comment_target', 'tracked_comment_issue');
    }
    target = rawTarget;
  }
  await store.pg.transaction(async () => {
    await store.pg.sql`INSERT INTO approval_alert_settings(repository_id, tracked_comment_issue, updated_at, updated_by)
      VALUES(${repositoryId}, ${target}, now(), ${actorId})
      ON CONFLICT (repository_id) DO UPDATE SET tracked_comment_issue=EXCLUDED.tracked_comment_issue,
        updated_at=now(), updated_by=EXCLUDED.updated_by`;
    store.audit(actorId, 'approval.tightening.alert_config_updated', `${repositoryId}:${target ?? 'off'}`, repositoryId);
  });
  return { tracked_comment_issue: target };
}

export async function readTighteningOverview(store: Store, repositoryId: string) {
  const stored = await readApprovalPolicy(store, repositoryId);
  const states = await listTighteningStates(store, repositoryId);
  const observations = await listTighteningObservations(store, repositoryId, undefined, 50);
  const events = await listTighteningEvents(store, repositoryId, undefined, 50);
  const escapes = await listEscapeCandidates(store, repositoryId, { limit: 100 });
  const [settings] = await store.pg.sql`SELECT tracked_comment_issue FROM approval_alert_settings WHERE repository_id=${repositoryId}`;
  const stateMap = new Map(states.map(state => [state.risk_type_id, state]));
  const riskTypes = stored.policy.risk_types.map(rt => {
    const state = stateMap.get(rt.id);
    const basePreview = { ...rt };
    const effective = state?.mode === 'enforced' && state.overlay ? applyTighteningOverlay(rt, state.overlay) : rt;
    return {
      risk_type_id: rt.id,
      name: rt.name,
      base: basePreview,
      mode: state?.mode ?? 'shadow',
      shadow_since: state?.shadow_since ?? null,
      overlay: state?.overlay ?? null,
      effective: {
        required_approvals: effective.required_approvals,
        required_signals: effective.required_signals,
        auto_enqueue_when_green: effective.auto_enqueue_when_green,
      },
      matched_prs: state?.matched_prs ?? 0,
      false_tightening_events: state?.false_tightening_events ?? 0,
      override_events: state?.override_events ?? 0,
      promoted_at: state?.promoted_at ?? null,
      promoted_by: state?.promoted_by ?? null,
      last_evaluated_at: state?.last_evaluated_at ?? null,
      last_trigger: state?.last_trigger ?? null,
    };
  });
  return {
    repository_id: repositoryId,
    definitions_version: stored.policy.definitions_version,
    inspection: {
      window_days: APPROVAL_TIGHTENING_DEFAULTS.windowDays,
      baseline_days: APPROVAL_TIGHTENING_DEFAULTS.baselineDays,
      min_merged_prs: APPROVAL_TIGHTENING_DEFAULTS.minMergedPrs,
      rate_multiplier: APPROVAL_TIGHTENING_DEFAULTS.rateMultiplier,
      rate_floor: APPROVAL_TIGHTENING_DEFAULTS.rateFloor,
      min_escape_events: APPROVAL_TIGHTENING_DEFAULTS.minEscapeEvents,
      nightly_consecutive_red: APPROVAL_TIGHTENING_DEFAULTS.nightlyConsecutiveRed,
      escape_horizon_days: APPROVAL_TIGHTENING_DEFAULTS.escapeHorizonDays,
      shadow_min_days: APPROVAL_TIGHTENING_DEFAULTS.shadowMinDays,
      shadow_min_matched_prs: APPROVAL_TIGHTENING_DEFAULTS.shadowMinMatchedPrs,
      max_override_rate: APPROVAL_TIGHTENING_DEFAULTS.maxOverrideRate,
    },
    alert_settings: { tracked_comment_issue: settings?.tracked_comment_issue == null ? null : Number(settings.tracked_comment_issue) },
    risk_types: riskTypes,
    observations,
    events,
    escape_candidates: escapes,
  };
}
