import {
  APPROVAL_POLICY_DEFINITIONS_VERSION,
  type ApprovalActor,
  type ApprovalCount,
  type ApprovalEvaluationInput,
  type ApprovalEvaluationResult,
  type ApprovalIgnoredApproval,
  type ApprovalPolicyDocument,
  type ApprovalRiskType,
  type ApprovalSignalId,
} from './types.js';
import { effectiveApprovalPolicy, PLATFORM_RISK_TYPES } from './policy.js';
import { detectPlatformFloor } from './floor.js';

type SourcedRiskType = ApprovalRiskType & { source: 'policy' | 'platform' };

const asCount = (value: number): ApprovalCount => (value >= 2 ? 2 : value >= 1 ? 1 : 0);

function dedupe<T>(items: T[]): T[] {
  return [...new Set(items)];
}

/**
 * Deterministic synthesizer for risk tiers (0/1/2 approvers) (#46).
 *
 * It takes the strictest requirement across every matched project risk type and the platform floor:
 * - required approvals: the maximum of matched types;
 * - self-approval / AI approval / auto-enqueue: allowed only when every matched type allows it;
 * - the platform floor and classifier failures can never permit auto-enqueue.
 *
 * The caller only passes classification output and approvals; no model is invoked here, so the result is reproducible.
 */
export function evaluateApproval(
  policyInput: ApprovalPolicyDocument | undefined,
  input: ApprovalEvaluationInput,
): ApprovalEvaluationResult {
  const policy = effectiveApprovalPolicy(policyInput);
  const mode = policy.mode === 'enforced' ? 'enforced' : 'shadow';
  const shadow = mode === 'shadow';
  const byId = new Map(policy.risk_types.map(type => [type.id, type]));

  const requestedIds = Array.isArray(input.matched_risk_type_ids)
    ? dedupe(input.matched_risk_type_ids.filter((id): id is string => typeof id === 'string' && id.length > 0))
    : [];
  const unknownIds = requestedIds.filter(id => !byId.has(id));
  const classifierError = input.classifier_error === true || unknownIds.length > 0;

  const floorHits = detectPlatformFloor({ files: input.files, policy_changed: input.policy_changed === true });
  if (classifierError && !floorHits.some(hit => hit.risk_type_id === 'platform:classifier_error')) {
    const codes = [
      ...(input.classifier_error === true ? ['classifier_error'] : []),
      ...(unknownIds.length ? ['unknown_risk_type'] : []),
    ];
    floorHits.push({
      risk_type_id: 'platform:classifier_error',
      reason: `${PLATFORM_RISK_TYPES['platform:classifier_error']!.name}: ${codes.join(', ')}${unknownIds.length ? ` (${unknownIds.slice(0, 5).join(', ')})` : ''}`,
      files: [],
      codes,
    });
  }

  const matched: SourcedRiskType[] = [];
  const seen = new Set<string>();
  const addMatched = (type: SourcedRiskType) => {
    if (seen.has(type.id)) return;
    seen.add(type.id);
    matched.push(type);
  };
  for (const hit of floorHits) {
    const platform = PLATFORM_RISK_TYPES[hit.risk_type_id];
    if (platform) addMatched({ ...platform, source: 'platform' });
  }
  for (const id of requestedIds) {
    const type = byId.get(id);
    if (type) addMatched({ ...type, source: 'policy' });
  }
  // Nothing matched and no floor/classifier failure: safe fallback requiring one human maintainer, never auto-enqueued.
  const fallbackUsed = matched.length === 0;
  if (fallbackUsed) addMatched({ ...PLATFORM_RISK_TYPES['platform:unclassified']!, source: 'platform' });

  const requiredApprovals = asCount(Math.max(0, ...matched.map(type => type.required_approvals)));
  const aiApprovalAllowed = matched.every(type => type.ai_approval_allowed);
  const selfApprovalCounts = matched.every(type => type.self_approval_counts);
  const autoEnqueuePolicy = matched.every(type => type.auto_enqueue_when_green);
  const requiredSignals: ApprovalSignalId[] = dedupe(matched.flatMap(type => [...type.required_signals]));
  const highRiskSlaHours = Math.max(24, ...matched.map(type => type.high_risk_sla_hours));

  const approvals: ApprovalActor[] = Array.isArray(input.approvals) ? input.approvals.filter(a => a && typeof a === 'object') : [];
  const ignoredApprovals: ApprovalIgnoredApproval[] = [];
  const qualified = new Set<string>();
  approvals.forEach((actor, index) => {
    const actorName = String(actor.login || actor.id || `anonymous-${index}`);
    const state = actor.state ?? 'approved';
    if (state !== 'approved') { ignoredApprovals.push({ actor: actorName, reason: 'not_approved' }); return; }
    if (actor.kind === 'bot') { ignoredApprovals.push({ actor: actorName, reason: 'bot' }); return; }
    if (actor.kind === 'ai') {
      if (!aiApprovalAllowed) { ignoredApprovals.push({ actor: actorName, reason: 'ai_approval_not_allowed' }); return; }
    } else {
      const isAuthor = actor.is_author === true || !!(input.author && actor.login && actor.login === input.author);
      if (isAuthor && !selfApprovalCounts) { ignoredApprovals.push({ actor: actorName, reason: 'self_approval_not_counted' }); return; }
      if (actor.is_maintainer !== true) { ignoredApprovals.push({ actor: actorName, reason: 'not_maintainer' }); return; }
    }
    // Judged last: an approval that would not count for its reviewer's sake keeps that reason.
    if (actor.invalidated === 'invalidated_by_push' || actor.invalidated === 'approval_expired') { ignoredApprovals.push({ actor: actorName, reason: actor.invalidated }); return; }
    const key = actor.login || actor.id || `anonymous-${index}`;
    if (qualified.has(key)) { ignoredApprovals.push({ actor: actorName, reason: 'duplicate' }); return; }
    qualified.add(key);
  });

  const qualifyingApprovals = qualified.size;
  const missingApprovals = Math.max(0, requiredApprovals - qualifyingApprovals);
  const approvalSatisfied = missingApprovals === 0;
  const greenSignals = new Set(Array.isArray(input.signals) ? input.signals.filter((signal): signal is string => typeof signal === 'string') : []);
  const missingSignals = requiredSignals.filter(signal => !greenSignals.has(signal));
  const floorTriggered = floorHits.length > 0;

  const wouldAllowMerge = approvalSatisfied;
  const wouldAutoEnqueue = wouldAllowMerge && autoEnqueuePolicy && missingSignals.length === 0 && !floorTriggered && !classifierError;
  const blockMerge = !shadow && !wouldAllowMerge;
  const autoEnqueueAllowed = !shadow && wouldAutoEnqueue;
  const matchedRiskTypes = matched.map(type => ({
    id: type.id,
    name: type.name,
    source: type.source,
    required_approvals: type.required_approvals,
    auto_enqueue_when_green: type.auto_enqueue_when_green,
  }));

  return {
    definitions_version: APPROVAL_POLICY_DEFINITIONS_VERSION,
    mode,
    shadow,
    required_approvals: requiredApprovals,
    approval_satisfied: approvalSatisfied,
    qualifying_approvals: qualifyingApprovals,
    missing_approvals: missingApprovals,
    ai_approval_allowed: aiApprovalAllowed,
    self_approval_counts: selfApprovalCounts,
    auto_enqueue_when_green: autoEnqueuePolicy,
    would_allow_merge: wouldAllowMerge,
    would_auto_enqueue: wouldAutoEnqueue,
    block_merge: blockMerge,
    auto_enqueue_allowed: autoEnqueueAllowed,
    floor_triggered: floorTriggered,
    floor_hits: floorHits,
    classifier_error: classifierError,
    fallback_used: fallbackUsed,
    matched_risk_types: matchedRiskTypes,
    required_signals: requiredSignals,
    missing_signals: missingSignals,
    high_risk_sla_hours: highRiskSlaHours,
    ignored_approvals: ignoredApprovals,
  };
}
