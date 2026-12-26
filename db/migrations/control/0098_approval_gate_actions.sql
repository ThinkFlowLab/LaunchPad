-- #46: audit trail of the actions the approval gate takes beyond evaluating a head.
-- One row per (repository, pull request, head, action, outcome, initiator). Repeating the same action on the same head
-- updates that row (latest target commit, latest Check Run, one more occurrence, last_at) instead of adding another one;
-- first_at keeps when it first happened.
-- head_sha is the pull request head the action was decided on; target_sha is the commit the action was published on or
-- aimed at. They differ for an evaluation inside the merge queue, which publishes on the queue's temporary commit and
-- writes no evaluation row: the row here is the only record of such a check.
-- Structured data only: no tokens, pull request bodies or free model text are stored.

CREATE TABLE approval_gate_actions (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  target_sha TEXT NOT NULL CHECK (target_sha ~ '^[0-9a-f]{40}$'),
  action TEXT NOT NULL CHECK (action IN ('queue_check_published', 'enforced_failure_published', 'enqueue', 'merge')),
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'neutral', 'failure', 'enqueued', 'merged', 'failed', 'refused')),
  initiator TEXT NOT NULL CHECK (initiator IN ('approval_check', 'github_write', 'console', 'personal_delegate')),
  check_run_id bigint,
  detail jsonb NOT NULL DEFAULT '{}',
  occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count > 0),
  first_at timestamptz NOT NULL DEFAULT now(),
  last_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, pr_number, head_sha, action, outcome, initiator)
);

CREATE INDEX approval_gate_actions_repository_pr_idx ON approval_gate_actions(repository_id, pr_number, last_at DESC);
