import type { Store } from '../../storage/database.js';
import { evaluateApprovalGate, type GateLog } from './service.js';
import { markSweepClosedPr, STICKY_SWEEP_BATCH, stickySweepCandidates, unmarkSweepClosedPr } from './sticky-storage.js';
import { GATE_TRIGGER_SOURCES, type GateTriggerSource } from './types.js';

/**
 * The daily sweep of approval stickiness. An approval that runs out of time, or a policy that is revised, changes
 * nothing on its own: no pull request event tells the gate. Once a day the sweep evaluates the affected pull requests
 * again, one after another, so their checks and merge decisions follow. It only calls the ordinary evaluation; every
 * candidate is isolated, so one failure never stops the rest, and the function never throws.
 */

export interface ApprovalSweepResult {
  /** How many pull requests were found. */
  candidates: number;
  /** How many were evaluated to a result or a recorded failure. */
  evaluated: number;
  /** How many were skipped, because the pull request closed or moved on, or because their stored trigger is unknown. */
  skipped: number;
  /** How many threw instead of reporting, which the evaluation itself never does. */
  failed: number;
}

const isTrigger = (value: unknown): value is GateTriggerSource => (GATE_TRIGGER_SOURCES as readonly string[]).includes(String(value));

export async function runApprovalStickinessSweep(options: {
  store: Store;
  /** Injected by tests; otherwise the wall clock decides what has expired. */
  now?: () => number;
  /** At most this many pull requests of each kind; the default is `STICKY_SWEEP_BATCH`. */
  limit?: number;
  log?: GateLog;
  /** Injected by tests; otherwise each evaluation opens its own installation client. */
  evaluate?: typeof evaluateApprovalGate;
}): Promise<ApprovalSweepResult> {
  const log = options.log ?? (line => console.log(JSON.stringify({ scope: 'approval_gate_sweep', ...line })));
  const result: ApprovalSweepResult = { candidates: 0, evaluated: 0, skipped: 0, failed: 0 };
  let candidates: Awaited<ReturnType<typeof stickySweepCandidates>>;
  try {
    candidates = await stickySweepCandidates(options.store.pg.sql, new Date(options.now?.() ?? Date.now()).toISOString(), options.limit ?? STICKY_SWEEP_BATCH);
  } catch {
    log({ type: 'approval_gate_sweep_unreadable' });
    return result;
  }
  result.candidates = candidates.length;
  const evaluate = options.evaluate ?? evaluateApprovalGate;
  for (const candidate of candidates) {
    if (!isTrigger(candidate.trigger_source)) {
      result.skipped++;
      continue;
    }
    try {
      // The pull request's current head is evaluated, whatever it is now: a closed pull request, or one whose
      // recorded head was replaced, is skipped by the evaluation itself.
      const outcome = await evaluate({ store: options.store, repositoryId: candidate.repository_id, prNumber: candidate.pr_number, trigger: candidate.trigger_source, now: options.now, log });
      if ('skipped' in outcome) {
        result.skipped++;
        // A closed or gone pull request stays a candidate on paper for good; it is recorded so it takes no further batch.
        if (outcome.skipped === 'pull_request_closed' || outcome.skipped === 'pull_request_missing') {
          await markSweepClosedPr(options.store.pg.sql, candidate.repository_id, candidate.pr_number, outcome.skipped).catch(() => undefined);
        }
      } else {
        result.evaluated++;
        await unmarkSweepClosedPr(options.store.pg.sql, candidate.repository_id, candidate.pr_number).catch(() => undefined);
      }
    } catch {
      result.failed++;
      log({ type: 'approval_gate_sweep_candidate_failed', repository_id: candidate.repository_id, pr_number: candidate.pr_number });
    }
  }
  log({ type: 'approval_gate_swept', ...result });
  return result;
}
