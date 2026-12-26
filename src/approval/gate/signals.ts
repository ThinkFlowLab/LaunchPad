import { CODE_REVIEW_CHECK_NAME } from '../../review/check-names.js';
import { APPROVAL_SIGNAL_IDS, type ApprovalSignalId } from '../types.js';
import { APPROVAL_GATE_CHECK_NAME, type GateSignalState, type GateSignalView } from './types.js';

/** One check run of the pull request head, as the gate reads it. */
export interface GateCheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  started_at?: string | null;
  created_at?: string | null;
  id?: number;
}

/**
 * The check name each single-check signal is read from. A signal without an entry here and without a prefix below has
 * no source yet and is reported as `no_source`.
 */
export const GATE_SIGNAL_CHECK_NAMES: Partial<Record<ApprovalSignalId, string>> = {
  unit_green: 'unit',
  e2e_green: 'e2e',
  review_clean: CODE_REVIEW_CHECK_NAME,
  ai_review_clean: CODE_REVIEW_CHECK_NAME,
};

/**
 * Signals read from every check whose name starts with the given prefix, ignoring case. `security_clean` reads the
 * code scanning checks GitHub runs (CodeQL); mapping other scanners is a later change to this registry, not to a policy.
 */
export const GATE_SIGNAL_CHECK_PREFIXES: Partial<Record<ApprovalSignalId, string>> = {
  security_clean: 'CodeQL',
};

/** Satisfied when every other check on the head has completed and passed. */
export const CI_GREEN_SIGNAL: ApprovalSignalId = 'ci_green';

const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

/** The run of `checkName` that started last on the head (re-runs included); the newest id breaks ties. */
export function latestCheckRun(runs: readonly GateCheckRun[], checkName: string): GateCheckRun | null {
  let latest: GateCheckRun | null = null;
  for (const run of runs) {
    if (run.name !== checkName) continue;
    if (!latest) {
      latest = run;
      continue;
    }
    const started = Date.parse(String(run.started_at ?? run.created_at ?? '')) || 0;
    const latestStarted = Date.parse(String(latest.started_at ?? latest.created_at ?? '')) || 0;
    if (started > latestStarted || (started === latestStarted && Number(run.id ?? 0) > Number(latest.id ?? 0))) latest = run;
  }
  return latest;
}

export function checkRunState(run: GateCheckRun | null): Exclude<GateSignalState, 'no_source'> {
  if (!run) return 'absent';
  if (run.status !== 'completed') return 'pending';
  return run.conclusion && PASSING_CONCLUSIONS.has(run.conclusion) ? 'satisfied' : 'failed';
}

const isPassing = (run: GateCheckRun) => run.status === 'completed' && !!run.conclusion && PASSING_CONCLUSIONS.has(run.conclusion);

/**
 * One run per check name: the one that started last, re-runs included. A failure of a run that a newer run of the same
 * check has replaced no longer describes the head.
 */
export function latestCheckRuns(runs: readonly GateCheckRun[]): GateCheckRun[] {
  const latest = new Map<string, GateCheckRun>();
  for (const run of runs) {
    const current = latest.get(run.name);
    if (!current || latestCheckRun([current, run], run.name) === run) latest.set(run.name, run);
  }
  return [...latest.values()];
}

/** State of one group of checks: absent when there is none, satisfied when all pass, failed once one has failed, else pending. */
function groupState(runs: readonly GateCheckRun[]): Exclude<GateSignalState, 'no_source'> {
  if (!runs.length) return 'absent';
  if (runs.every(isPassing)) return 'satisfied';
  // A failure is final for this head; checks still running only matter when nothing has failed.
  return runs.some(run => run.status === 'completed' && !isPassing(run)) ? 'failed' : 'pending';
}

function ciGreenState(runs: readonly GateCheckRun[], excluded: readonly string[]): Exclude<GateSignalState, 'no_source'> {
  return groupState(latestCheckRuns(runs).filter(run => !excluded.includes(run.name)));
}

/** The latest run of every check whose name starts with `prefix`, ignoring case. */
export function latestPrefixedCheckRuns(runs: readonly GateCheckRun[], prefix: string): GateCheckRun[] {
  const needle = prefix.toLowerCase();
  return latestCheckRuns(runs).filter(run => run.name.toLowerCase().startsWith(needle));
}

/**
 * The state of every approval signal on one head. The gate's own check run is left out of `ci_green`, otherwise the
 * first evaluation would always find a pending check: itself.
 */
export function gateSignalViews(runs: readonly GateCheckRun[], options: { exclude?: readonly string[] } = {}): GateSignalView[] {
  const excluded = [APPROVAL_GATE_CHECK_NAME, ...(options.exclude ?? [])];
  return APPROVAL_SIGNAL_IDS.map(signal => {
    if (signal === CI_GREEN_SIGNAL) return { signal, check_name: null, state: ciGreenState(runs, excluded) };
    const prefix = GATE_SIGNAL_CHECK_PREFIXES[signal];
    if (prefix) return { signal, check_name: prefix, state: groupState(latestPrefixedCheckRuns(runs, prefix)) };
    const checkName = GATE_SIGNAL_CHECK_NAMES[signal];
    if (!checkName) return { signal, check_name: null, state: 'no_source' };
    return { signal, check_name: checkName, state: checkRunState(latestCheckRun(runs, checkName)) };
  });
}

/** The ids of the signals that are satisfied; these are what the evaluator receives as green signals. */
export const satisfiedGateSignals = (views: readonly GateSignalView[]): string[] => views
  .filter(view => view.state === 'satisfied')
  .map(view => view.signal);
