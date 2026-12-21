-- Interactive personal PR merge confirmation tickets for Feishu card callbacks.
-- Every confirmation binds strictly to repository, PR number, head_sha, and (for direct requests) the requesting actor.

CREATE TABLE IF NOT EXISTS personal_merge_confirmations (
  id text PRIMARY KEY,
  connector_id text NOT NULL,
  chat_id text NOT NULL,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number integer NOT NULL,
  head_sha text NOT NULL,
  pr_title text NOT NULL DEFAULT '',
  pr_url text NOT NULL DEFAULT '',
  merge_method text NOT NULL DEFAULT 'merge' CHECK (merge_method IN ('merge', 'squash', 'rebase', 'enqueue')),
  requester_principal_id text,
  requester_open_id text,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  consumed_by_principal_id text,
  consumed_result jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_personal_merge_confirmations_chat
  ON personal_merge_confirmations(connector_id, chat_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_personal_merge_confirmations_expires
  ON personal_merge_confirmations(expires_at)
  WHERE consumed_at IS NULL;
