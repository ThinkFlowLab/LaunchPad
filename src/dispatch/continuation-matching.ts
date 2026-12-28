export interface ContinueOption {
  id: string;
  task_id: string;
  kind: string;
  status: string;
  summary: string;
  created_at: string;
  match: 'object';
  writes?: string[];
  object_type?: string | null;
  object_number?: number | null;
}

/** True for tasks bound to the event's own object (or linked root Issue / bot PR). */
export const isObjectContinuation = (option: Pick<ContinueOption, 'match'>): boolean => option.match === 'object';

/**
 * True when a continuation candidate holds every GitHub write capability required by a rule (for example,
 * `pull-request-push` requires `['review']`, so a `report` task without `'review'` is skipped instead of
 * swallowing the new commit).
 */
export function continuationMatchesRequiredWrites(
  option: Pick<ContinueOption, 'kind' | 'writes'>,
  requiredWrites: readonly string[] | null | undefined,
): boolean {
  const needed = (requiredWrites ?? []).filter((w): w is string => typeof w === 'string' && w.length > 0);
  if (!needed.length) return true;
  if (Array.isArray(option.writes)) {
    return needed.every(w => option.writes!.includes(w));
  }
  const inferred = new Set<string>();
  if (option.kind === 'review.pr' || option.kind === 'review.issue') inferred.add('review');
  if (option.kind === 'development.pr' || option.kind === 'development.issue' || option.kind === 'task.development') inferred.add('pull_request');
  return needed.every(w => inferred.has(w));
}

// Both rule engines respect the order supplied by the dispatcher.
export function findRuleContinuation(
  candidates: readonly ContinueOption[],
  requiredWrites: readonly string[],
  activeOnly: boolean,
): ContinueOption | undefined {
  return candidates.find(task =>
    isObjectContinuation(task)
    && (!activeOnly || !['succeeded', 'completed', 'pr_opened', 'cancelled'].includes(task.status))
    && continuationMatchesRequiredWrites(task, requiredWrites),
  );
}
