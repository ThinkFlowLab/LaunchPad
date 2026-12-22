import type { Store } from '../storage/database.js';
import { fail, type Json } from '../core/security.js';
import {
  evaluatePersonalGitHubPermission,
  type PersonalGitHubCapability,
} from './permissions.js';
import type { GitHubNativeRole } from '../identity/personal-identity.js';
import type { PersonalReviewEvent } from './github-client.js';

/**
 * Non-overridable platform safety floor: PRs touching GitHub Actions workflows or CODEOWNERS
 * may never be auto-approved or auto-labeled by an autonomous personal delegate.
 */
export const PLATFORM_HIGH_RISK_PATTERNS = [
  '.github/workflows/**',
  '.github/workflows/*',
  '.github/CODEOWNERS',
  'CODEOWNERS',
  'docs/CODEOWNERS',
] as const;

export const ALLOWED_TRIGGER_EVENTS = [
  'pull_request.review_requested',
  'pull_request.labeled',
  'pull_request.synchronize',
  'pull_request.ready_for_review',
  'pull_request.reopened',
  'check_run.completed',
  'pull_request_review.submitted',
  'issue_comment.created',
] as const;

export type PersonalDelegateTriggerEvent = (typeof ALLOWED_TRIGGER_EVENTS)[number];

export interface DelegateDecision {
  outcome: 'act' | 'escalate' | 'noop';
  review_event: PersonalReviewEvent | 'NONE';
  review_body: string;
  add_labels: string[];
  remove_labels: string[];
  escalation_reason: string;
  summary: string;
}

export interface GuardrailEvaluationInput {
  store: Store;
  ownerPrincipalId: string;
  ownerGitHubUserId: string;
  accountId: string;
  repositoryId: string;
  reviewedHeadSha: string;
  livePr: {
    state: string;
    draft: boolean;
    headSha: string;
    authorUserId: string | null;
    changedFiles: string[];
    changedLines: number;
  };
  liveNativeRole: GitHubNativeRole;
  delegationReady: boolean;
  delegationError?: string | null;
  allowedActions: readonly string[];
  humanOnlyPaths: readonly string[];
  maxChangedLines: number | null;
  triggerEvent?: string;
  allowCommentRebuttalOverride?: boolean;
  decision: DelegateDecision;
}

export type GuardrailEvaluationResult =
  | {
      allow: true;
      actions: {
        reviewEvent: PersonalReviewEvent | null;
        reviewBody: string;
        addLabels: string[];
        removeLabels: string[];
      };
    }
  | {
      allow: false;
      disposition: 'escalated' | 'skipped';
      reason: string;
      detail: string;
      matchedPaths?: string[];
      missingDelegationAccountId?: string;
    };

function normalizePath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches a repository-relative path against a safe glob/prefix pattern (`*`, `**`, `?`, trailing `/`).
 */
export function matchesPathPattern(rawPattern: string, rawFilePath: string): boolean {
  const filePath = normalizePath(rawFilePath);
  const pattern = normalizePath(rawPattern);
  if (!pattern || !filePath || pattern.length > 256) return false;

  if (pattern.endsWith('/')) {
    return filePath.startsWith(pattern);
  }
  if (!pattern.includes('*') && !pattern.includes('?')) {
    return filePath === pattern || filePath.startsWith(pattern + '/');
  }

  let regexSrc = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          regexSrc += '(?:.*/)?';
          i += 2;
        } else {
          regexSrc += '.*';
          i += 1;
        }
      } else {
        regexSrc += '[^/]*';
      }
    } else if (ch === '?') {
      regexSrc += '[^/]';
    } else {
      regexSrc += escapeRegExp(ch);
    }
  }
  regexSrc += '$';
  try {
    return new RegExp(regexSrc).test(filePath);
  } catch {
    return false;
  }
}

export function findMatchingPaths(patterns: readonly string[], files: readonly string[]): string[] {
  if (!patterns.length || !files.length) return [];
  const matched: string[] = [];
  for (const file of files) {
    if (patterns.some(pattern => matchesPathPattern(pattern, file))) {
      matched.push(file);
    }
  }
  return matched;
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/**
 * Validates and normalizes a personal delegate's `allowed_actions` list.
 * Supports: `review.approve`, `review.request_changes`, `review.comment`,
 * `label.add`, `label.remove`, `label.add:<label>`, `label.remove:<label>`.
 * Never permits merge actions (`pr.merge` is interactive-only and forbidden for autonomous delegates).
 */
export function normalizeAllowedActions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return fail(400, 'invalid_allowed_actions');
  if (raw.length > 64) fail(400, 'invalid_allowed_actions');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') fail(400, 'invalid_allowed_actions');
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > 80 || CONTROL_CHARS_RE.test(trimmed)) {
      fail(400, 'invalid_allowed_actions');
    }
    if (
      trimmed === 'review.approve'
      || trimmed === 'review.request_changes'
      || trimmed === 'review.comment'
      || trimmed === 'label.add'
      || trimmed === 'label.remove'
    ) {
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
      continue;
    }
    if (trimmed.startsWith('label.add:') || trimmed.startsWith('label.remove:')) {
      const colonIdx = trimmed.indexOf(':');
      const prefix = trimmed.slice(0, colonIdx);
      const label = trimmed.slice(colonIdx + 1).trim();
      if (!label || label.length > 50 || label === '*' || CONTROL_CHARS_RE.test(label)) {
        fail(400, 'invalid_allowed_actions');
      }
      const normalized = `${prefix}:${label}`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
      continue;
    }
    fail(400, 'invalid_allowed_actions');
  }
  return out;
}

export function isActionAllowedByDelegate(
  allowedActions: readonly string[],
  kind: 'review.approve' | 'review.request_changes' | 'review.comment' | 'label.add' | 'label.remove',
  label?: string,
): boolean {
  if (kind === 'review.approve' || kind === 'review.request_changes' || kind === 'review.comment') {
    return allowedActions.includes(kind);
  }
  if (!label) return false;
  const targetLower = label.toLowerCase();
  for (const spec of allowedActions) {
    if (spec === kind) return true;
    if (spec.startsWith(kind + ':')) {
      const allowedLabel = spec.slice(kind.length + 1).trim().toLowerCase();
      if (allowedLabel === targetLower) return true;
    }
  }
  return false;
}

function sanitizeLabelList(raw: unknown, field: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 20) return fail(400, 'invalid_delegate_decision', field);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') fail(400, 'invalid_delegate_decision', field);
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 50 || CONTROL_CHARS_RE.test(trimmed)) {
      fail(400, 'invalid_delegate_decision', field);
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

export function validateDelegateDecision(raw: unknown): DelegateDecision {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(400, 'invalid_delegate_decision');
  }
  const obj = raw as Json;
  const outcome = String(obj.outcome ?? '').trim();
  if (outcome !== 'act' && outcome !== 'escalate' && outcome !== 'noop') {
    return fail(400, 'invalid_delegate_decision', 'outcome');
  }
  const rawEvent = obj.review_event === undefined || obj.review_event === null || obj.review_event === ''
    ? 'NONE'
    : String(obj.review_event).trim().toUpperCase();
  if (!['NONE', 'APPROVE', 'REQUEST_CHANGES', 'COMMENT'].includes(rawEvent)) {
    return fail(400, 'invalid_delegate_decision', 'review_event');
  }
  const reviewBody = typeof obj.review_body === 'string' ? obj.review_body.trim().slice(0, 32_000) : '';
  const addLabels = sanitizeLabelList(obj.add_labels, 'add_labels');
  const removeLabels = sanitizeLabelList(obj.remove_labels, 'remove_labels');
  const escalationReason = typeof obj.escalation_reason === 'string'
    ? obj.escalation_reason.trim().slice(0, 1000)
    : '';
  const summary = typeof obj.summary === 'string' ? obj.summary.trim().slice(0, 8000) : '';
  if (!summary) {
    return fail(400, 'invalid_delegate_decision', 'summary');
  }
  if (rawEvent === 'REQUEST_CHANGES' && !reviewBody) {
    return fail(400, 'invalid_delegate_decision', 'review_body');
  }
  if (rawEvent === 'COMMENT' && !reviewBody) {
    return fail(400, 'invalid_delegate_decision', 'review_body');
  }
  if (outcome === 'escalate' && !escalationReason) {
    return fail(400, 'invalid_delegate_decision', 'escalation_reason');
  }
  return {
    outcome,
    review_event: rawEvent as DelegateDecision['review_event'],
    review_body: reviewBody,
    add_labels: addLabels,
    remove_labels: removeLabels,
    escalation_reason: escalationReason,
    summary,
  };
}

function reviewEventToCapability(event: PersonalReviewEvent): PersonalGitHubCapability {
  if (event === 'APPROVE') return 'pr.review.approve';
  if (event === 'REQUEST_CHANGES') return 'pr.review.request_changes';
  return 'pr.review.comment';
}

function reviewEventToActionKind(event: PersonalReviewEvent): 'review.approve' | 'review.request_changes' | 'review.comment' {
  if (event === 'APPROVE') return 'review.approve';
  if (event === 'REQUEST_CHANGES') return 'review.request_changes';
  return 'review.comment';
}

/**
 * Evaluates all five control-plane guardrails before executing any write via `PersonalDelegateGitHubClient`:
 * 1. TOCTOU head_sha & PR state re-check
 * 2. Live delegation & GitHub native repository membership re-check
 * 3. Self-PR protection (forbids self-approval / self-request-changes)
 * 4. Platform floor (`.github/workflows/**`, `CODEOWNERS`) + user `human_only_paths` + `max_changed_lines` escalation
 * 5. Delegate `allowed_actions` + channel-agnostic `personal_github_permissions` (`autonomous`) allowlist check
 */
export async function evaluateDelegateGuardrails(
  input: GuardrailEvaluationInput,
): Promise<GuardrailEvaluationResult> {
  const { decision, livePr } = input;

  // Guardrail 1: TOCTOU head_sha & PR state verification
  if (String(livePr.state).toLowerCase() !== 'open') {
    return {
      allow: false,
      disposition: 'skipped',
      reason: 'pr_not_open',
      detail: `Pull request is no longer open (state=${livePr.state}).`,
    };
  }
  if (livePr.draft) {
    return {
      allow: false,
      disposition: 'skipped',
      reason: 'pr_is_draft',
      detail: 'Pull request is currently a draft.',
    };
  }
  if (livePr.headSha !== input.reviewedHeadSha) {
    return {
      allow: false,
      disposition: 'skipped',
      reason: 'head_sha_drifted',
      detail: `Pull request head SHA moved from ${input.reviewedHeadSha.slice(0, 12)} to ${livePr.headSha.slice(0, 12)} during review.`,
    };
  }

  const reviewEvent = decision.review_event === 'NONE' ? null : decision.review_event;
  const addLabels = decision.add_labels;
  const removeLabels = decision.remove_labels;
  const hasApprovalOrLabelWrite = reviewEvent === 'APPROVE' || addLabels.length > 0 || removeLabels.length > 0;

  // Guardrail 4 (high-risk paths & diff size): evaluated before any write so risky PRs always escalate clearly.
  if (hasApprovalOrLabelWrite) {
    const platformMatches = findMatchingPaths(PLATFORM_HIGH_RISK_PATTERNS, livePr.changedFiles);
    if (platformMatches.length > 0) {
      return {
        allow: false,
        disposition: 'escalated',
        reason: 'platform_high_risk_path',
        detail: `PR modifies platform-protected high-risk files (${platformMatches.slice(0, 5).join(', ')}); autonomous approve/label actions are forbidden.`,
        matchedPaths: platformMatches,
      };
    }
    const userMatches = findMatchingPaths(input.humanOnlyPaths, livePr.changedFiles);
    if (userMatches.length > 0) {
      return {
        allow: false,
        disposition: 'escalated',
        reason: 'human_only_path',
        detail: `PR modifies human-only paths (${userMatches.slice(0, 5).join(', ')}); escalated to human review.`,
        matchedPaths: userMatches,
      };
    }
    if (input.maxChangedLines !== null && livePr.changedLines > input.maxChangedLines) {
      return {
        allow: false,
        disposition: 'escalated',
        reason: 'max_changed_lines_exceeded',
        detail: `PR changes ${livePr.changedLines} lines, exceeding max_changed_lines (${input.maxChangedLines}); escalated to human review.`,
      };
    }
  }

  // Anti-prompt-injection rebuttal guardrail: untrusted PR comments may never trigger state-changing reviews
  // (APPROVE / REQUEST_CHANGES) or label writes unless the owner explicitly opted in via `allow_comment_rebuttal_override`.
  // By default only explanatory COMMENT replies are permitted directly.
  const hasRebuttalStateChange = hasApprovalOrLabelWrite || reviewEvent === 'REQUEST_CHANGES';
  if (input.triggerEvent === 'issue_comment.created' && !input.allowCommentRebuttalOverride && hasRebuttalStateChange) {
    return {
      allow: false,
      disposition: 'escalated',
      reason: 'comment_rebuttal_requires_human_override',
      detail:
        'Comment-triggered rebuttal proposed state-changing review or label writes while allow_comment_rebuttal_override is disabled; escalated to human owner.',
    };
  }

  // Guardrail 3: Self-PR protection
  if (
    livePr.authorUserId
    && input.ownerGitHubUserId
    && String(livePr.authorUserId) === String(input.ownerGitHubUserId)
    && (reviewEvent === 'APPROVE' || reviewEvent === 'REQUEST_CHANGES')
  ) {
    return {
      allow: false,
      disposition: 'skipped',
      reason: 'skipped_self_pr',
      detail: 'Cannot submit APPROVE or REQUEST_CHANGES on your own pull request.',
    };
  }

  // Guardrail 2: Live GitHub native repository membership & personal working-App delegation check
  if (input.liveNativeRole === 'none') {
    return {
      allow: false,
      disposition: 'escalated',
      reason: 'repository_access_revoked',
      detail: 'Your GitHub account no longer has native repository access; action blocked.',
    };
  }
  if (!input.delegationReady) {
    return {
      allow: false,
      disposition: 'escalated',
      reason: 'missing_personal_delegation',
      detail: input.delegationError
        ? `Personal GitHub delegation is not ready for this repository's working App (${input.delegationError}).`
        : 'Personal GitHub delegation is missing or expired for this repository\'s working App.',
      missingDelegationAccountId: input.accountId,
    };
  }

  // Guardrail 5: Delegate allowed_actions & source personal_github_permissions (autonomous)
  if (reviewEvent) {
    const actionKind = reviewEventToActionKind(reviewEvent);
    if (!isActionAllowedByDelegate(input.allowedActions, actionKind)) {
      return {
        allow: false,
        disposition: 'escalated',
        reason: 'delegate_action_not_allowed',
        detail: `Action "${actionKind}" is not in this personal delegate's allowed_actions.`,
      };
    }
    const perm = await evaluatePersonalGitHubPermission(input.store, {
      principalId: input.ownerPrincipalId,
      accountId: input.accountId,
      repositoryId: input.repositoryId,
      capability: reviewEventToCapability(reviewEvent),
      triggerMode: 'autonomous',
    });
    if (!perm.allowed) {
      return {
        allow: false,
        disposition: 'escalated',
        reason: `personal_permission_${perm.reason}`,
        detail: `Personal GitHub permission denied for ${reviewEventToCapability(reviewEvent)} in autonomous mode (${perm.reason}).`,
      };
    }
  }

  for (const label of addLabels) {
    if (!isActionAllowedByDelegate(input.allowedActions, 'label.add', label)) {
      return {
        allow: false,
        disposition: 'escalated',
        reason: 'delegate_action_not_allowed',
        detail: `Label addition "${label}" is not in this personal delegate's allowed_actions.`,
      };
    }
    const perm = await evaluatePersonalGitHubPermission(input.store, {
      principalId: input.ownerPrincipalId,
      accountId: input.accountId,
      repositoryId: input.repositoryId,
      capability: 'pr.label.write',
      triggerMode: 'autonomous',
      labels: [label],
    });
    if (!perm.allowed) {
      return {
        allow: false,
        disposition: 'escalated',
        reason: `personal_permission_${perm.reason}`,
        detail: `Personal GitHub permission denied for adding label "${label}" in autonomous mode (${perm.reason}).`,
      };
    }
  }

  for (const label of removeLabels) {
    if (!isActionAllowedByDelegate(input.allowedActions, 'label.remove', label)) {
      return {
        allow: false,
        disposition: 'escalated',
        reason: 'delegate_action_not_allowed',
        detail: `Label removal "${label}" is not in this personal delegate's allowed_actions.`,
      };
    }
    const perm = await evaluatePersonalGitHubPermission(input.store, {
      principalId: input.ownerPrincipalId,
      accountId: input.accountId,
      repositoryId: input.repositoryId,
      capability: 'pr.label.write',
      triggerMode: 'autonomous',
      labels: [label],
    });
    if (!perm.allowed) {
      return {
        allow: false,
        disposition: 'escalated',
        reason: `personal_permission_${perm.reason}`,
        detail: `Personal GitHub permission denied for removing label "${label}" in autonomous mode (${perm.reason}).`,
      };
    }
  }

  return {
    allow: true,
    actions: {
      reviewEvent,
      reviewBody: decision.review_body,
      addLabels,
      removeLabels,
    },
  };
}
