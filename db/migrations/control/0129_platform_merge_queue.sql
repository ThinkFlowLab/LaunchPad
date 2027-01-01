-- Issue #609: Platform-managed serial merge queue for private repositories without GitHub native Merge Queue.
-- Also introduces shared schema projections (`repository_required_checks`, `pr_merge_queue_states`) aligned with #608.

CREATE TABLE IF NOT EXISTS repository_required_checks (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  base_branch TEXT NOT NULL,
  check_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'github_ruleset', 'github_protection')),
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, base_branch, check_key)
);

CREATE INDEX IF NOT EXISTS repository_required_checks_repo_branch
  ON repository_required_checks(repository_id, base_branch);

CREATE TABLE IF NOT EXISTS pr_merge_queue_states (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL CHECK (pr_number >= 1),
  source TEXT NOT NULL CHECK (source IN ('github_native', 'launchpad')),
  state TEXT NOT NULL CHECK (state IN ('queued', 'preparing', 'verifying', 'merging', 'merged', 'removed', 'cancelled', 'paused')),
  base_branch TEXT NOT NULL,
  position INTEGER,
  locked_head_sha TEXT,
  temp_branch TEXT,
  reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, pr_number)
);

CREATE INDEX IF NOT EXISTS pr_merge_queue_states_repo_state
  ON pr_merge_queue_states(repository_id, state, updated_at DESC);

CREATE TABLE merge_queue_configs (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  base_branch TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  validation_mode TEXT NOT NULL DEFAULT 'temp_branch' CHECK (validation_mode IN ('temp_branch', 'pr_checks_reverify')),
  merge_method TEXT NOT NULL DEFAULT 'squash' CHECK (merge_method IN ('merge', 'squash', 'rebase')),
  timeout_minutes INTEGER NOT NULL DEFAULT 60 CHECK (timeout_minutes >= 1 AND timeout_minutes <= 480),
  reverify_workflow TEXT,
  reverify_workflow_inputs JSONB NOT NULL DEFAULT '{}'::jsonb,
  paused BOOLEAN NOT NULL DEFAULT FALSE,
  paused_reason TEXT,
  paused_at TIMESTAMPTZ,
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, base_branch)
);

CREATE TABLE merge_queue_entries (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  base_branch TEXT NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number >= 1),
  pr_node_id TEXT,
  pr_title TEXT,
  pr_url TEXT,
  is_fork BOOLEAN NOT NULL DEFAULT FALSE,
  fork_approved_by TEXT,
  locked_head_sha TEXT NOT NULL,
  candidate_base_sha TEXT,
  temp_branch TEXT,
  temp_commit_sha TEXT,
  verified_tree_sha TEXT,
  merge_method TEXT NOT NULL CHECK (merge_method IN ('merge', 'squash', 'rebase')),
  validation_mode TEXT NOT NULL CHECK (validation_mode IN ('temp_branch', 'pr_checks_reverify')),
  state TEXT NOT NULL CHECK (state IN ('queued', 'preparing', 'verifying', 'merging', 'merged', 'removed', 'cancelled')),
  position INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 0,
  enqueued_by TEXT NOT NULL,
  enqueued_source TEXT NOT NULL DEFAULT 'github_write' CHECK (enqueued_source IN ('github_write', 'console', 'personal_delegate', 'approval_gate', 'api')),
  merge_request_ref TEXT,
  merge_commit_sha TEXT,
  reverify_dispatched_base_sha TEXT,
  reverify_dispatched_at TIMESTAMPTZ,
  verification_started_at TIMESTAMPTZ,
  last_checked_at TIMESTAMPTZ,
  next_poll_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  failure_code TEXT,
  failure_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);

-- At most one active queue entry per PR in a repository.
CREATE UNIQUE INDEX merge_queue_entries_active_pr
  ON merge_queue_entries(repository_id, pr_number)
  WHERE state IN ('queued', 'preparing', 'verifying', 'merging');

-- Strict serial queue invariant: at most one entry in-flight per (repository_id, base_branch).
CREATE UNIQUE INDEX merge_queue_entries_single_inflight
  ON merge_queue_entries(repository_id, base_branch)
  WHERE state IN ('preparing', 'verifying', 'merging');

CREATE INDEX merge_queue_entries_queue_order
  ON merge_queue_entries(repository_id, base_branch, position ASC, created_at ASC)
  WHERE state IN ('queued', 'preparing', 'verifying', 'merging');

CREATE INDEX merge_queue_entries_due_poll
  ON merge_queue_entries(next_poll_at ASC)
  WHERE state IN ('queued', 'preparing', 'verifying', 'merging');
