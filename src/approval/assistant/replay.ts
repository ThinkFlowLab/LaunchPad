import type { ApprovalPolicyDocument } from '../types.js';
import { evaluateApproval } from '../engine.js';
import { classifierEnabled, parseClassifierOutput, type GateClassifierChange } from '../gate/classifier.js';

/**
 * Replays a change to the risk types of an approval policy on the repository's recent pull requests (#46).
 *
 * Every sampled pull request is classified under the current policy and under the candidate one, and evaluated on both
 * sides by the gate's own evaluator, so each number says what the gate would have asked of that pull request. The model
 * calls and the pull requests are injected: this module holds the sampling, the comparison and the time limit, and is
 * deterministic to test.
 */

/** Proposed defaults, pending Owner sign-off: the most recent merged pull requests a replay classifies. */
export const REPLAY_SAMPLE_SIZE = 30;
/** Proposed defaults, pending Owner sign-off: every pull request a replay classifies, reverted ones included. */
export const REPLAY_MAX_PULL_REQUESTS = 50;
/** Proposed defaults, pending Owner sign-off: the classifications a replay runs at the same time. */
export const REPLAY_CONCURRENCY = 4;
/** Proposed defaults, pending Owner sign-off: how long a replay may take; one that runs out of time is incomplete. */
export const REPLAY_LIMIT_MS = 120_000;

export interface ReplayPullRequest {
  pr_number: number;
  title: string;
  /** Repository-relative paths of the pull request's changed files. */
  files: string[];
  /** The pull request that reverted this one, as the delivery metrics record it; null when none did. */
  reverted_by_pr_number: number | null;
  /** When the pull request was merged; null when it was not. */
  merged_at: string | null;
}

/** How many sampled pull requests the gate asks 0, 1 or 2 human approvals of. */
export interface ReplayShare {
  zeros: number;
  ones: number;
  twos: number;
}

export interface ReplayReport {
  /** False when the replay ran out of time: the counts then cover the pull requests it did classify. */
  complete: boolean;
  sample: { recent: number; reverted_added: number; total: number };
  /** Under the current policy. */
  before: ReplayShare;
  /** Under the candidate policy. */
  after: ReplayShare;
  /** The reverted pull requests of the sample under the candidate policy. */
  reverted: { total: number; still_blocked: number; unblocked_pr_numbers: number[] };
  /** Pull requests whose classification failed on each side. A failed classifier asks for an approval, as in the gate. */
  classifier_errors: { before: number; after: number };
  duration_ms: number;
}

/** One classification of one pull request under one policy: the model's answer, parsed by the gate's own parser. */
export type ReplayClassify = (policy: ApprovalPolicyDocument, change: GateClassifierChange) => Promise<unknown>;

const emptyShare = (): ReplayShare => ({ zeros: 0, ones: 0, twos: 0 });

function count(share: ReplayShare, required: number): void {
  if (required >= 2) share.twos += 1;
  else if (required >= 1) share.ones += 1;
  else share.zeros += 1;
}

/**
 * The pull requests a replay classifies: the most recent merged ones, then the reverted ones beyond them, newest first,
 * up to `max` in all. A reverted pull request among the recent ones is counted once.
 */
export function selectReplaySample(
  pulls: readonly ReplayPullRequest[],
  limits: { recent?: number; max?: number } = {},
): { sample: ReplayPullRequest[]; recent: number; reverted_added: number } {
  const recent = limits.recent ?? REPLAY_SAMPLE_SIZE;
  const max = limits.max ?? REPLAY_MAX_PULL_REQUESTS;
  const merged = pulls
    .filter((pull): pull is ReplayPullRequest & { merged_at: string } => !!pull.merged_at)
    .sort((a, b) => b.merged_at.localeCompare(a.merged_at) || b.pr_number - a.pr_number);
  const chosen = new Map<number, ReplayPullRequest>();
  for (const pull of merged.slice(0, recent)) chosen.set(pull.pr_number, pull);
  const recentCount = chosen.size;
  let revertedAdded = 0;
  for (const pull of merged) {
    if (chosen.size >= max) break;
    if (pull.reverted_by_pr_number === null || chosen.has(pull.pr_number)) continue;
    chosen.set(pull.pr_number, pull);
    revertedAdded += 1;
  }
  return { sample: [...chosen.values()], recent: recentCount, reverted_added: revertedAdded };
}

/**
 * Replays `candidate` against `current` on the pull requests `pulls` holds. A policy without risk types reaches no
 * model, as in the gate; a classification that fails or names an unknown risk type is a classifier error, which the
 * evaluator answers with an approval, as it does in the gate. Once `limitMs` has passed no further pull request is
 * classified and the report is incomplete.
 */
export async function replayPolicyChange(input: {
  current: ApprovalPolicyDocument;
  candidate: ApprovalPolicyDocument;
  pulls: readonly ReplayPullRequest[];
  classify: ReplayClassify;
  now?: () => number;
  limitMs?: number;
  concurrency?: number;
}): Promise<ReplayReport> {
  const now = input.now ?? (() => Date.now());
  const limitMs = input.limitMs ?? REPLAY_LIMIT_MS;
  const concurrency = input.concurrency ?? REPLAY_CONCURRENCY;
  const started = now();
  const { sample, recent, reverted_added: revertedAdded } = selectReplaySample(input.pulls);
  const report: ReplayReport = {
    complete: true,
    sample: { recent, reverted_added: revertedAdded, total: sample.length },
    before: emptyShare(),
    after: emptyShare(),
    reverted: {
      total: sample.filter(pull => pull.reverted_by_pr_number !== null).length,
      still_blocked: 0,
      unblocked_pr_numbers: [],
    },
    classifier_errors: { before: 0, after: 0 },
    duration_ms: 0,
  };

  const classify = async (policy: ApprovalPolicyDocument, change: GateClassifierChange): Promise<{ ids: string[]; error: boolean }> => {
    if (!classifierEnabled(policy)) return { ids: [], error: false };
    try {
      const parsed = parseClassifierOutput(await input.classify(policy, change), policy);
      if (!parsed.ok) return { ids: [], error: true };
      return { ids: parsed.matched_risk_type_ids, error: parsed.unknown_risk_type_ids.length > 0 };
    } catch {
      return { ids: [], error: true };
    }
  };
  /** What the gate would ask of one pull request under one policy. */
  const requirement = async (policy: ApprovalPolicyDocument, change: GateClassifierChange): Promise<{ required: number; error: boolean }> => {
    const classified = await classify(policy, change);
    const required = evaluateApproval(policy, {
      files: [...change.files],
      matched_risk_type_ids: classified.ids,
      classifier_error: classified.error,
    }).required_approvals;
    return { required, error: classified.error };
  };

  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const pull = sample[next++];
      if (!pull) return;
      if (now() - started >= limitMs) {
        report.complete = false;
        return;
      }
      const change: GateClassifierChange = { title: pull.title, files: pull.files };
      const before = await requirement(input.current, change);
      // A pull request is counted on both sides or on neither.
      if (now() - started >= limitMs) {
        report.complete = false;
        return;
      }
      const after = await requirement(input.candidate, change);
      if (before.error) report.classifier_errors.before += 1;
      if (after.error) report.classifier_errors.after += 1;
      count(report.before, before.required);
      count(report.after, after.required);
      if (pull.reverted_by_pr_number !== null && after.required < 1) report.reverted.unblocked_pr_numbers.push(pull.pr_number);
    }
  };
  if (sample.length) await Promise.all(Array.from({ length: Math.min(concurrency, sample.length) }, () => worker()));
  report.reverted.still_blocked = report.reverted.total - report.reverted.unblocked_pr_numbers.length;
  report.reverted.unblocked_pr_numbers.sort((a, b) => a - b);
  report.duration_ms = now() - started;
  return report;
}
