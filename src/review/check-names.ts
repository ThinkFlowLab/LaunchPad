/**
 * Keep Check Run naming rules independent of publication so review input validation and approval gate signals
 * can use them without loading the task engine.
 */
export const CODE_REVIEW_CHECK_NAME = 'launchpad/code-review';
export const REVIEW_CHECK_NAME_PATTERN = /^launchpad\/[a-z0-9][a-z0-9._-]{0,63}$/;

export function normalizeReviewCheckName(raw?: unknown): string {
  if (raw === undefined || raw === null || raw === '') return CODE_REVIEW_CHECK_NAME;
  if (typeof raw !== 'string') throw new Error('invalid_check_run_name');
  const trimmed = raw.trim();
  if (!REVIEW_CHECK_NAME_PATTERN.test(trimmed)) throw new Error('invalid_check_run_name');
  return trimmed;
}
