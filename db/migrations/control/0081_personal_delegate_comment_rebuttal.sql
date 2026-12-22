-- Personal delegate PR comment rebuttal (`issue_comment.created`):
-- 1. Explicit per-delegate anti-prompt-injection guardrail policy (`allow_comment_rebuttal_override`, default false).
-- 2. Comment-level deduplication (`trigger_comment_id`) and immutable redacted comment snapshot (`trigger_context`) on `personal_delegate_runs`.

ALTER TABLE personal_delegates
  ADD COLUMN IF NOT EXISTS allow_comment_rebuttal_override boolean NOT NULL DEFAULT false;

ALTER TABLE personal_delegate_runs
  ADD COLUMN IF NOT EXISTS trigger_comment_id bigint,
  ADD COLUMN IF NOT EXISTS trigger_context jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS idx_personal_delegate_runs_comment_unique
  ON personal_delegate_runs (delegate_id, repository_id, pr_number, trigger_comment_id)
  WHERE trigger_comment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_personal_delegate_runs_pr_lookup
  ON personal_delegate_runs (delegate_id, repository_id, pr_number, created_at DESC);
