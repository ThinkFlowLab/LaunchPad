-- #46: break-glass windows of the approval gate. A window is opened for one pull request by a console account that may
-- save the repository's approval policy, so that an urgent change can merge without the approvals the project's own
-- risk types ask for. While the window is open the platform floor still stands (a maintainer approval for workflow,
-- trusted-instruction and policy files, and for a failed classifier), as do the required signals and the rule against
-- automatic enqueueing. Both tables belong to the approval gate and are written by the control plane alone. No earlier
-- table is changed.

-- One row per window. A window ends at `expires_at`, or earlier when a person ends it. `reason` is the text the opener
-- wrote: it is kept for the audit and the review only, and is never written into a check run or a pull request comment.
-- A window that ran out of time gets `ended_at` when the pull request's next window is opened; until then it is told
-- apart from an open one by `expires_at`.
CREATE TABLE approval_break_glass_windows (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  -- Counts the repository's windows, from 1.
  window_number INTEGER NOT NULL CHECK (window_number > 0),
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  -- The pull request's head when the window was opened.
  head_sha TEXT NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  -- The pull request's author as GitHub named them when the window was opened; empty when GitHub named none.
  author_login TEXT NOT NULL DEFAULT '',
  -- The console account that opened the window, and the GitHub login that account is linked to (empty when none is).
  opened_by TEXT NOT NULL,
  opener_login TEXT NOT NULL DEFAULT '',
  -- Whether the opener is the pull request's author. The platform floor is then the only approval left, so the review
  -- of the window lists this flag on its own.
  opener_is_pr_author smallint NOT NULL CHECK (opener_is_pr_author IN (0, 1)),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  started_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  -- NULL while the window is open. `expired` is written when the window ran out of time, `ended_early` when a person
  -- ended it; only then is `ended_by` and `end_note` set.
  ended_at timestamptz,
  end_reason TEXT CHECK (end_reason IS NULL OR end_reason IN ('expired', 'ended_early')),
  ended_by TEXT,
  end_note TEXT CHECK (end_note IS NULL OR length(end_note) BETWEEN 1 AND 500),
  -- The review every window gets: its conclusion, who closed it and when. NULL until the review is closed.
  review_resolution TEXT CHECK (review_resolution IS NULL OR length(review_resolution) BETWEEN 1 AND 2000),
  review_closed_at timestamptz,
  review_closed_by TEXT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, window_number),
  CHECK (expires_at > started_at),
  CHECK ((end_reason IS NULL) = (ended_at IS NULL)),
  CHECK ((end_reason = 'ended_early') = (ended_by IS NOT NULL)),
  CHECK ((review_resolution IS NULL) = (review_closed_at IS NULL)),
  CHECK ((review_resolution IS NULL) = (review_closed_by IS NULL))
);

-- One open window per pull request at a time.
CREATE UNIQUE INDEX approval_break_glass_windows_open_idx ON approval_break_glass_windows (repository_id, pr_number) WHERE ended_at IS NULL;
-- The evaluation, the merge decision and the sweep look a pull request's windows up by time.
CREATE INDEX approval_break_glass_windows_pr_idx ON approval_break_glass_windows (repository_id, pr_number, expires_at);

-- The heads a window let through: the ones evaluated with the window's relaxation (`evaluation`), and the ones a person
-- merged or enqueued through the platform while the window was open (`merge`, `enqueue`). A head's `evaluation` row is
-- replaced by each of its evaluations that rely on a window and removed by one that does not, so it says whether the
-- head's latest evaluation rests on a window. It also keeps the approvals the head needed without the window.
CREATE TABLE approval_break_glass_heads (
  repository_id TEXT NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  window_number INTEGER NOT NULL CHECK (window_number > 0),
  head_sha TEXT NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  purpose TEXT NOT NULL CHECK (purpose IN ('evaluation', 'merge', 'enqueue')),
  -- Who asked for the merge or the enqueue, with the meaning `approval_gate_actions.initiator` has; `approval_check`
  -- for an evaluation.
  initiator TEXT NOT NULL CHECK (initiator IN ('approval_check', 'github_write', 'console', 'personal_delegate')),
  -- Set with an `evaluation` row only: the approvals the head needed without the window, and the risk types that asked
  -- for them.
  strict_required_approvals INTEGER CHECK (strict_required_approvals IS NULL OR strict_required_approvals >= 0),
  strict_matched_risk_types jsonb,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, pr_number, head_sha, purpose),
  FOREIGN KEY (repository_id, window_number) REFERENCES approval_break_glass_windows(repository_id, window_number) ON DELETE CASCADE
);
