-- Records exact (repository_id, branch, head_sha) commits that passed control-plane push preflight
-- security scanning and independent QA inside `push_bot_branch`. Allows deferring the terminal green
-- `launchpad/code-review` Check Run until an open non-draft Bot PR actually exists (POST /pulls,
-- PATCH /pulls/{n} draft -> false, or pull_request.ready_for_review), guaranteeing
-- check_run.completed_at >= pr.created_at and proper pull_requests association.

CREATE TABLE bot_branch_qa_passes (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  branch text NOT NULL,
  head_sha text NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  task_id text NOT NULL DEFAULT '',
  qa_outcome text NOT NULL CHECK (qa_outcome IN ('pass', 'pass_with_issues')),
  verified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, branch, head_sha)
);
