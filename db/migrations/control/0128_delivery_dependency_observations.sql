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

-- Safe one-time backfill from projections that existed before these observation tables (#288 Phase 2):
-- ordinary merged/closed PRs from PR metrics/state/link/board projections, and Issue state from board/lifecycle
-- projections plus persisted GitHub issue webhook payloads (which carry the completed vs not_planned close reason).
WITH candidates AS (
  SELECT repository_id, pr_number::bigint AS number,
    CASE WHEN merged_at IS NOT NULL OR state = 'merged' THEN 'merged'
         WHEN state = 'closed' THEN 'closed' ELSE 'open' END AS state,
    coalesce(merged_at, closed_at, updated_at) AS observed_at,
    NULL::text AS html_url, 0 AS source_rank
  FROM pr_lifecycle_metrics
  UNION ALL
  SELECT repository_id, number,
    CASE WHEN merged = 1 OR lower(coalesce(state, '')) = 'merged' THEN 'merged'
         WHEN lower(coalesce(state, '')) = 'closed' THEN 'closed' ELSE 'open' END,
    CASE WHEN updated_at ~ '^[0-9]{4}-' THEN updated_at::timestamptz ELSE NULL END,
    html_url, 1
  FROM bot_pr_states
  UNION ALL
  SELECT repository_id, pr_number,
    CASE WHEN state = 'merged' THEN 'merged' WHEN state = 'closed' THEN 'closed' ELSE 'open' END,
    last_seen_at, nullif(url, ''), 2
  FROM pull_request_links
  UNION ALL
  SELECT repository_id, object_number,
    lower(github_state), coalesce(state_at, last_seen), NULL::text, 3
  FROM board_objects
  WHERE object_type = 'pr' AND lower(coalesce(github_state, '')) IN ('open', 'merged')
), ranked AS (
  SELECT repository_id, number, state, html_url, coalesce(observed_at, now()) AS observed_at,
    row_number() OVER (
      PARTITION BY repository_id, number
      ORDER BY CASE state WHEN 'merged' THEN 0 ELSE 1 END,
        observed_at DESC NULLS LAST,
        source_rank
    ) AS rn
  FROM candidates
)
INSERT INTO pull_request_observations(repository_id, number, state, html_url, observed_at)
SELECT repository_id, number, state, html_url, observed_at
FROM ranked WHERE rn = 1
ON CONFLICT (repository_id, number) DO UPDATE SET
  state = CASE
    WHEN pull_request_observations.state = 'merged' THEN 'merged'
    WHEN excluded.observed_at > pull_request_observations.observed_at THEN excluded.state
    ELSE pull_request_observations.state
  END,
  html_url = CASE WHEN excluded.observed_at >= pull_request_observations.observed_at
    THEN coalesce(excluded.html_url, pull_request_observations.html_url)
    ELSE pull_request_observations.html_url END,
  observed_at = greatest(pull_request_observations.observed_at, excluded.observed_at);

WITH candidates AS (
  SELECT repository_id, object_number AS number,
    lower(github_state) AS state, NULL::text AS state_reason,
    coalesce(state_at, last_seen) AS observed_at, 0 AS source_rank
  FROM board_objects
  WHERE object_type = 'issue' AND lower(coalesce(github_state, '')) IN ('open', 'closed')
  UNION ALL
  SELECT repository_id, issue_number,
    lower(state), NULL::text,
    coalesce(closed_at, updated_at), 1
  FROM issue_lifecycle_metrics
  WHERE lower(coalesce(state, '')) IN ('open', 'closed')
), ranked AS (
  SELECT repository_id, number, state, state_reason, coalesce(observed_at, now()) AS observed_at,
    row_number() OVER (PARTITION BY repository_id, number ORDER BY observed_at DESC NULLS LAST, source_rank) AS rn
  FROM candidates
)
INSERT INTO issue_observations(repository_id, number, state, state_reason, observed_at)
SELECT repository_id, number, state, state_reason, observed_at
FROM ranked WHERE rn = 1
ON CONFLICT (repository_id, number) DO UPDATE SET
  state = CASE WHEN excluded.observed_at > issue_observations.observed_at
    THEN excluded.state ELSE issue_observations.state END,
  observed_at = greatest(issue_observations.observed_at, excluded.observed_at);

-- Exception-safe UTF-8/JSON decoding for historical delivery bodies (invalid byte sequences or malformed JSON are
-- skipped rather than aborting the migration).
CREATE OR REPLACE FUNCTION pg_temp.safe_payload_jsonb(data bytea) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  text_value text;
BEGIN
  IF data IS NULL OR octet_length(data) = 0 THEN RETURN NULL; END IF;
  text_value := convert_from(data, 'UTF8');
  IF NOT pg_input_is_valid(text_value, 'jsonb') THEN RETURN NULL; END IF;
  RETURN text_value::jsonb;
EXCEPTION WHEN others THEN
  RETURN NULL;
END
$$;

WITH payload_issues AS (
  SELECT DISTINCT ON (d.repository_id, (x.issue->>'number')::bigint)
    d.repository_id,
    (x.issue->>'number')::bigint AS number,
    lower(coalesce(x.issue->>'state', '')) AS state,
    CASE WHEN lower(coalesce(x.issue->>'state', '')) = 'closed'
      THEN nullif(left(lower(btrim(coalesce(x.issue->>'state_reason', ''))), 64), '')
      ELSE NULL END AS state_reason,
    CASE WHEN x.issue->>'html_url' ~ '^https?://' THEN left(x.issue->>'html_url', 500) ELSE NULL END AS html_url,
    d.received_at
  FROM deliveries d
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN d.body_complete = 1 AND d.payload_removed_at IS NULL AND d.payload_ref IS NULL
        AND octet_length(d.payload) > 0
      THEN pg_temp.safe_payload_jsonb(d.payload) -> 'issue'
    END AS issue
  ) x
  WHERE d.repository_id IS NOT NULL AND d.event = 'issues'
    AND x.issue IS NOT NULL AND x.issue->'pull_request' IS NULL
    AND x.issue->>'number' ~ '^[1-9][0-9]*$'
    AND lower(coalesce(x.issue->>'state', '')) IN ('open', 'closed')
  ORDER BY d.repository_id, (x.issue->>'number')::bigint, d.received_at DESC, d.seq DESC
)
INSERT INTO issue_observations(repository_id, number, state, state_reason, html_url, observed_at)
SELECT repository_id, number, state, state_reason, html_url, received_at
FROM payload_issues
ON CONFLICT (repository_id, number) DO UPDATE SET
  state = excluded.state,
  state_reason = CASE WHEN excluded.state = 'closed'
    THEN coalesce(excluded.state_reason, issue_observations.state_reason) ELSE NULL END,
  html_url = coalesce(excluded.html_url, issue_observations.html_url),
  observed_at = excluded.observed_at
WHERE excluded.observed_at > issue_observations.observed_at
  OR (
    excluded.observed_at = issue_observations.observed_at
    AND excluded.state = 'closed' AND issue_observations.state = 'closed'
    AND issue_observations.state_reason IS NULL AND excluded.state_reason IS NOT NULL
  );

DROP FUNCTION IF EXISTS pg_temp.safe_payload_jsonb(bytea);
