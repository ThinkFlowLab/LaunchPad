-- #46: approval stickiness (whether a human approval still counts after the pull request got a new commit, or grew old).
-- Both tables belong to the approval gate and are written when a pull request head is evaluated. No earlier table is
-- changed.

-- The listing of one head as GitHub showed it, so a later evaluation can tell whether the pull request's own content
-- changed since a reviewer approved. `files` holds, per file, the path, status, line counts, blob SHA and the patch
-- (repository content, capped per file). No token, control-plane path or free model text is stored.
CREATE TABLE approval_head_snapshots (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  -- 0 when GitHub's listing was shorter than the pull request's changes; such a listing can never match another one.
  complete smallint NOT NULL DEFAULT 0 CHECK (complete IN (0, 1)),
  -- SHA-256 over every file; NULL when the content of some file could not be established.
  fingerprint TEXT CHECK (fingerprint IS NULL OR fingerprint ~ '^[0-9a-f]{64}$'),
  file_count INTEGER NOT NULL DEFAULT 0 CHECK (file_count >= 0),
  changed_paths jsonb NOT NULL DEFAULT '[]',
  files jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, pr_number, head_sha)
);

-- One row per reviewer for the head a decision was made on: whether their approval counts, why it stopped to, when it
-- expires and whether its invalidation was announced on the pull request. Writing a head's rows deletes the rows of the
-- pull request's earlier heads, and the snapshots of heads that are neither current nor bound to a kept approval.
CREATE TABLE approval_sticky_decisions (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  -- `id:<GitHub user id>` or `login:<login>`, as reviews are folded by reviewer.
  reviewer TEXT NOT NULL CHECK (length(reviewer) BETWEEN 3 AND 200),
  -- The commit the approval was given on; NULL when the review named none.
  bound_sha TEXT CHECK (bound_sha IS NULL OR bound_sha ~ '^[0-9a-f]{40}$'),
  outcome TEXT NOT NULL CHECK (outcome IN ('kept_direct', 'kept_sync', 'kept_incremental', 'kept_unchecked', 'invalidated')),
  reason TEXT CHECK (reason IS NULL OR reason IN (
    'bound_unknown', 'head_unreadable', 'bound_snapshot_missing', 'bound_unreadable', 'formal_profile',
    'net_diff_changed', 'increment_file_added', 'increment_too_large', 'increment_unreadable', 'red_line_path',
    'requirement_unknown', 'requirement_raised', 'changes_requested', 'increment_declined', 'increment_unreviewed',
    'approval_expired')),
  login TEXT NOT NULL DEFAULT '',
  increment_files jsonb NOT NULL DEFAULT '[]',
  increment_lines INTEGER NOT NULL DEFAULT 0 CHECK (increment_lines >= 0),
  submitted_at timestamptz,
  expires_at timestamptz,
  -- Who asked for the evaluation, with the meaning `approval_gate_actions.initiator` has.
  initiator TEXT NOT NULL CHECK (initiator IN ('approval_check', 'github_write', 'console', 'personal_delegate')),
  policy_revision INTEGER NOT NULL CHECK (policy_revision >= 0),
  comment_posted smallint NOT NULL DEFAULT 0 CHECK (comment_posted IN (0, 1)),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, pr_number, head_sha, reviewer)
);

-- A pull request the daily sweep found closed or gone. It is never a candidate of the sweep again until a pull
-- request event evaluates it, so closed pull requests cannot fill the sweep's batches.
CREATE TABLE approval_sweep_closed_prs (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  reason TEXT NOT NULL CHECK (reason IN ('pull_request_closed', 'pull_request_missing')),
  marked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, pr_number)
);

-- The daily sweep looks for approvals that expired.
CREATE INDEX approval_sticky_decisions_expiry_idx ON approval_sticky_decisions (repository_id, pr_number, head_sha, expires_at) WHERE outcome LIKE 'kept_%';
