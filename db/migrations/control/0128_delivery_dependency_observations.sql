-- Phase 2 of #288: persist same-repo PR and Issue observations used by blocked_by dependency resolution.
-- Ordinary PRs (not bot PRs and without closing-keyword links) and dependency Issues closed before a partial PR
-- settles have no durable state projection; these tables let dependency resolution stay order-independent.

CREATE TABLE IF NOT EXISTS pull_request_observations (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  number bigint NOT NULL CHECK (number > 0),
  state text NOT NULL CHECK (state IN ('open', 'merged', 'closed')),
  html_url text,
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, number)
);

CREATE TABLE IF NOT EXISTS issue_observations (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  number bigint NOT NULL CHECK (number > 0),
  state text NOT NULL CHECK (state IN ('open', 'closed')),
  state_reason text,
  html_url text,
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, number)
);
