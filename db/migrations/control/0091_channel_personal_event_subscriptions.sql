-- Personal Feishu DM event subscriptions (#341):
-- Purely additive extension of `channel_event_subscriptions` (single source of truth) and
-- `channel_event_deliveries` so private chats (`kind = 'personal'`, `chat_type = 'p2p'`) can opt into
-- dynamic `project_scope = 'all_accessible'` (strictly confined by user permissions ∩ Feishu app tenant scope)
-- and personal semantic filters (`mentions_me`, `review_requested_for_me`, `assigned_to_me`, `codeowner_me`,
-- `authored_by_me`, `exclude_self`), while group subscriptions remain strictly restricted to explicit `selected`
-- projects and empty `personal_filters`.

ALTER TABLE channel_event_subscriptions
  ADD COLUMN IF NOT EXISTS project_scope text NOT NULL DEFAULT 'selected'
  CHECK (project_scope IN ('selected', 'all_accessible'));

ALTER TABLE channel_event_subscriptions
  ADD COLUMN IF NOT EXISTS personal_filters jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE channel_event_subscriptions
  DROP CONSTRAINT IF EXISTS channel_event_subscriptions_personal_only_check;

ALTER TABLE channel_event_subscriptions
  ADD CONSTRAINT channel_event_subscriptions_personal_only_check
  CHECK (kind = 'personal' OR (project_scope = 'selected' AND personal_filters = '{}'::jsonb));

-- Partial index supporting fast per-owner project-view lookup of `all_accessible` personal subscriptions.
CREATE INDEX IF NOT EXISTS channel_event_subscriptions_all_accessible
  ON channel_event_subscriptions (owner_id, created_at DESC, id ASC)
  WHERE project_scope = 'all_accessible' AND state <> 'deleted';

-- Record personal match reasons (JSON array string of PersonalMatchReason) on `assistant_readonly` deliveries.
ALTER TABLE channel_event_deliveries
  ADD COLUMN IF NOT EXISTS match_reasons text;
