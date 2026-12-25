-- Human final-authority review waivers: persists each deterministic override triggered when a human
-- dismisses the bot's CHANGES_REQUESTED review via GitHub's native Dismiss review action, unblocking
-- `launchpad/code-review` for that commit and feeding prior-waiver context into subsequent rounds.

CREATE TABLE pr_review_human_waivers (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number integer NOT NULL,
  head_sha text NOT NULL,
  review_id bigint NOT NULL,
  delivery_id text NOT NULL DEFAULT '',
  actor_login text NOT NULL,
  actor_github_id text NOT NULL,
  dismissed_by_author boolean NOT NULL DEFAULT false,
  reason text NOT NULL DEFAULT '',
  waived_findings jsonb NOT NULL DEFAULT '[]'::jsonb,
  check_run_id bigint,
  check_run_name text NOT NULL DEFAULT 'launchpad/code-review',
  dismissed_review_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  resolved_comment_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repository_id, pr_number, review_id)
);

CREATE INDEX pr_review_human_waivers_pr
  ON pr_review_human_waivers (repository_id, pr_number, created_at DESC);

CREATE INDEX pr_review_human_waivers_head
  ON pr_review_human_waivers (repository_id, pr_number, head_sha);
