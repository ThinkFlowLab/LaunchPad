-- #46: change proposals of the approval policy. A proposal is drafted by the management assistant from an
-- administrator's natural-language instruction. It holds the risk-type list a model drafted, the instruction it came
-- from, the difference to the current policy and the report of replaying the repository's recent pull requests under the
-- current policy and under the candidate one. A proposal never changes a policy by itself: an account that may save the
-- repository's approval policy applies it, through the same validation as any save, which appends a revision like any
-- other. The table belongs to the control plane alone. No earlier table is changed, and dropping this one leaves every
-- saved policy and revision untouched.

CREATE TABLE approval_policy_change_proposals (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  -- Counts the repository's proposals, from 1.
  proposal_number INTEGER NOT NULL CHECK (proposal_number > 0),
  id TEXT NOT NULL UNIQUE,
  -- The revision of the policy the candidate was drafted against. Applying refuses once the active revision moved on.
  base_revision INTEGER NOT NULL CHECK (base_revision >= 0),
  -- The risk types the model drafted: the only part of a policy a proposal may change. Empty until drafted.
  candidate_risk_types jsonb NOT NULL DEFAULT '[]',
  -- The administrator's instruction, kept for the audit and the review.
  instruction_text TEXT NOT NULL CHECK (length(instruction_text) BETWEEN 1 AND 2000),
  -- The difference between the base and the candidate, and the replay report. Both are written by the control plane.
  diff jsonb,
  replay_report jsonb,
  -- `drafting` while the candidate is drafted and replayed; `pending` until an administrator applies or rejects it;
  -- `expired` when its time ran out first; `failed` when drafting, replaying or applying went wrong.
  state TEXT NOT NULL CHECK (state IN ('drafting', 'pending', 'applied', 'rejected', 'expired', 'failed')),
  -- Where the instruction came from: the console's API, or the management assistant in a console conversation.
  source TEXT NOT NULL CHECK (source IN ('console_api', 'console_assistant')),
  -- The console account that asked for the proposal, and the one that applied or rejected it.
  requested_by TEXT NOT NULL,
  decided_by TEXT,
  applied_revision INTEGER,
  failure_category TEXT CHECK (failure_category IS NULL OR length(failure_category) BETWEEN 1 AND 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, proposal_number),
  CHECK (expires_at > created_at),
  CHECK ((state = 'applied') = (applied_revision IS NOT NULL)),
  CHECK ((state IN ('applied', 'rejected', 'expired', 'failed')) = (decided_at IS NOT NULL)),
  CHECK ((state IN ('applied', 'rejected')) = (decided_by IS NOT NULL)),
  CHECK (state NOT IN ('pending', 'applied') OR replay_report IS NOT NULL),
  CHECK (state NOT IN ('pending', 'applied') OR diff IS NOT NULL),
  CHECK ((state = 'failed') = (failure_category IS NOT NULL))
);

-- One open proposal per repository at a time: one being drafted, or one waiting for a decision.
CREATE UNIQUE INDEX approval_policy_change_proposals_open_idx
  ON approval_policy_change_proposals (repository_id) WHERE state IN ('drafting', 'pending');
-- The console lists a repository's proposals, newest first.
CREATE INDEX approval_policy_change_proposals_list_idx
  ON approval_policy_change_proposals (repository_id, created_at DESC);
