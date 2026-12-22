-- Explicit user profile (#78): sealed per-user profile, its content-free audit trail, server-recorded management turn
-- origins, and per-row notification deferral for personal quiet hours (user profile and subscription policy kept apart).
CREATE TABLE user_profiles (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version = 1),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  profile_sealed text,
  privacy_epoch bigint NOT NULL DEFAULT 0 CHECK (privacy_epoch >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Content-free audit of profile changes: action, actor, revision and changed field names, never profile values.
CREATE TABLE profile_audit (
  id bigserial PRIMARY KEY,
  actor_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('profile.update', 'profile.clear', 'profile.disabled')),
  resource_id text NOT NULL,
  revision bigint NOT NULL,
  changed_field_names text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX profile_audit_resource ON profile_audit (resource_id, created_at, id);

-- Server-recorded provenance of a management turn. Clients never supply this value; legacy rows keep an explicit
-- unknown class so they are never treated as trusted private turns.
ALTER TABLE management_messages ADD COLUMN origin_kind text NOT NULL DEFAULT 'legacy_unknown'
  CHECK (origin_kind IN ('web_private', 'feishu_private', 'project_private', 'timer', 'event_subscription', 'title', 'own_task', 'diagnostic',
    'group', 'project_role', 'subagent', 'legacy_unknown'));

-- Outgoing delivery classes. Existing rows are legacy_unknown and are never classified by message text.
ALTER TABLE channel_outbox ADD COLUMN profile_recipient_id text;
ALTER TABLE channel_outbox ADD COLUMN profile_deferred_until bigint NOT NULL DEFAULT 0;
ALTER TABLE channel_outbox ADD COLUMN delivery_class text NOT NULL DEFAULT 'legacy_unknown'
  CHECK (delivery_class IN ('async_personal', 'interactive', 'timer', 'group', 'security', 'legacy_unknown'));

ALTER TABLE notification_outbox ADD COLUMN profile_recipient_id text;
ALTER TABLE notification_outbox ADD COLUMN profile_deferred_until bigint NOT NULL DEFAULT 0;
ALTER TABLE notification_outbox ADD COLUMN policy_deferred_until bigint NOT NULL DEFAULT 0;
ALTER TABLE notification_outbox ADD COLUMN delivery_class text NOT NULL DEFAULT 'legacy_unknown'
  CHECK (delivery_class IN ('async_personal', 'interactive', 'timer', 'group', 'security', 'legacy_unknown'));

-- Effective claim time is the greatest of the network retry clock, the profile quiet-hours deferral and (for event
-- subscriptions) the subscription policy clock. Both probes and claims use these expressions.
CREATE INDEX notification_outbox_due
  ON notification_outbox (GREATEST(next_attempt, profile_deferred_until, policy_deferred_until), id)
  WHERE state IN ('pending', 'retry');
CREATE INDEX notification_outbox_profile_recipient
  ON notification_outbox (profile_recipient_id)
  WHERE state IN ('pending', 'retry', 'sending');
DROP INDEX channel_outbox_due;
CREATE INDEX channel_outbox_due
  ON channel_outbox (GREATEST(next_attempt, profile_deferred_until), created_at)
  WHERE state IN ('queued', 'retry', 'sending');
CREATE INDEX channel_outbox_profile_recipient
  ON channel_outbox (profile_recipient_id)
  WHERE state IN ('queued', 'retry', 'sending');
