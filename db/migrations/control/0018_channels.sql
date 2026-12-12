-- Chat channels (design/postgresql W6): connections, inbound events, the outbox, the chat ledger with history sync and
-- summaries, group assistant bindings and turns, interactive cards, media, rosters and chat schedules. Columns keep the
-- names, integer millisecond times, 0/1 flags and sealed/encoded text payloads they had in SQLite, so the SQLite copies
-- (keyed by `mirror_version`, removed with SQLite in W11) and the import need no conversion.

CREATE TABLE channel_credentials (
  id text PRIMARY KEY,
  sealed text NOT NULL
);

CREATE TABLE channel_connectors (
  id text PRIMARY KEY,
  provider text NOT NULL,
  app_id text NOT NULL,
  installation_tenant text NOT NULL,
  bot_open_id text NOT NULL,
  application_type text NOT NULL,
  transport text NOT NULL,
  credential_ref text NOT NULL,
  enabled bigint NOT NULL,
  revision bigint NOT NULL,
  last_received_at bigint,
  last_error text,
  created_at bigint NOT NULL,
  connection_state text NOT NULL DEFAULT 'idle',
  app_name text NOT NULL DEFAULT '',
  tenant_name text NOT NULL DEFAULT '',
  app_name_source text NOT NULL DEFAULT '',
  owner_tenant text NOT NULL DEFAULT '',
  created_by text NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX channel_installation_key ON channel_connectors (provider, app_id, installation_tenant);

-- One row per provider event: the unique keys make a redelivered event a no-op (ON CONFLICT DO NOTHING).
CREATE TABLE channel_inbox (
  id text PRIMARY KEY,
  connector_id text NOT NULL,
  event_id text NOT NULL,
  dedup_key text NOT NULL,
  payload text NOT NULL,
  state text NOT NULL,
  error text,
  conversation_id text,
  message_id text,
  created_at bigint NOT NULL,
  context_revision bigint,
  chat_ref text,
  UNIQUE (connector_id, event_id),
  UNIQUE (connector_id, dedup_key)
);
CREATE INDEX channel_inbox_conversation ON channel_inbox (conversation_id);
CREATE INDEX channel_inbox_active ON channel_inbox (created_at) WHERE state IN ('queued','submitted');
CREATE INDEX channel_inbox_chat_pending ON channel_inbox (chat_ref, state);

CREATE TABLE channel_reactions (
  source_event text PRIMARY KEY REFERENCES channel_inbox (id),
  state text NOT NULL,
  reaction_id text,
  attempts bigint NOT NULL DEFAULT 0,
  next_attempt bigint NOT NULL DEFAULT 0,
  last_error text
);
CREATE INDEX channel_reactions_pending ON channel_reactions (state, next_attempt);

CREATE TABLE channel_sessions (
  id text PRIMARY KEY,
  connector_id text NOT NULL,
  installation_tenant text NOT NULL,
  actor_tenant text NOT NULL,
  actor_id text NOT NULL,
  chat_id text NOT NULL,
  thread_id text NOT NULL,
  project_id text NOT NULL,
  principal_id text NOT NULL,
  conversation_id text NOT NULL,
  last_message_at bigint NOT NULL DEFAULT 0,
  context_revision bigint NOT NULL DEFAULT 0,
  connector_revision bigint NOT NULL DEFAULT 0,
  UNIQUE (connector_id, installation_tenant, actor_tenant, actor_id, chat_id, thread_id, project_id, principal_id)
);

CREATE TABLE channel_bind_requests (
  challenge_hash text PRIMARY KEY,
  connector_id text NOT NULL,
  subject text NOT NULL,
  expires_at bigint NOT NULL,
  oauth_state text,
  principal_id text,
  session_ref text,
  binding_ref text,
  confirmation_hash text,
  consumed_at bigint,
  identity_id text,
  superseded_at bigint,
  code_hash text
);
CREATE UNIQUE INDEX channel_bind_code ON channel_bind_requests (code_hash);

CREATE TABLE channel_oauth_links (
  state_hash text PRIMARY KEY,
  challenge_hash text NOT NULL
);

CREATE TABLE channel_outbox (
  id text PRIMARY KEY,
  connector_id text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  source_event text,
  payload text NOT NULL,
  state text NOT NULL,
  attempts bigint NOT NULL DEFAULT 0,
  next_attempt bigint NOT NULL,
  last_error text,
  remote_message_id text,
  created_at bigint NOT NULL
);
CREATE INDEX channel_outbox_due ON channel_outbox (next_attempt) WHERE state IN ('queued','retry','sending');

CREATE TABLE channel_control_operations (
  id text PRIMARY KEY,
  project_id text,
  receipt text NOT NULL
);

CREATE TABLE channel_chats (
  id text PRIMARY KEY,
  provider text NOT NULL,
  app_id text NOT NULL,
  installation_tenant text NOT NULL,
  chat_id text NOT NULL,
  chat_type text NOT NULL,
  connector_id text NOT NULL,
  state text NOT NULL DEFAULT 'active',
  revision bigint NOT NULL DEFAULT 1,
  created_at bigint NOT NULL,
  last_received_at bigint NOT NULL,
  retention_days bigint,
  retained_after bigint NOT NULL DEFAULT 0,
  context_revision bigint NOT NULL DEFAULT 1,
  type_verified bigint NOT NULL DEFAULT 0,
  display_name text NOT NULL DEFAULT '',
  UNIQUE (provider, app_id, installation_tenant, chat_id)
);

CREATE TABLE channel_audiences (
  chat_id text PRIMARY KEY REFERENCES channel_chats (id),
  revision bigint NOT NULL DEFAULT 1,
  verified_until bigint NOT NULL DEFAULT 0,
  checked_at bigint NOT NULL DEFAULT 0,
  members text,
  last_error text
);

CREATE TABLE channel_employee_grants (
  id text PRIMARY KEY,
  chat_id text NOT NULL REFERENCES channel_chats (id),
  project_id text NOT NULL,
  principal_id text NOT NULL UNIQUE,
  role_id text NOT NULL,
  maintainer_id text NOT NULL,
  binding_id text NOT NULL,
  capabilities text NOT NULL,
  enabled bigint NOT NULL,
  revision bigint NOT NULL,
  created_at bigint NOT NULL,
  participation text NOT NULL DEFAULT 'mentions',
  UNIQUE (chat_id, project_id)
);

CREATE TABLE channel_personal_owners (
  chat_id text PRIMARY KEY REFERENCES channel_chats (id),
  principal_id text NOT NULL,
  actor_id text NOT NULL,
  actor_tenant text NOT NULL
);

-- Tasks the management assistant created during a private-chat turn, so their results return to that chat.
CREATE TABLE channel_personal_tasks (
  task_id text PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  chat_id text NOT NULL,
  principal_id text NOT NULL,
  source_message text NOT NULL,
  command_id text NOT NULL,
  created_at bigint NOT NULL
);

CREATE TABLE channel_messages (
  chat_id text NOT NULL REFERENCES channel_chats (id),
  message_id text NOT NULL,
  sender_id text NOT NULL,
  sender_tenant text NOT NULL,
  sender_type text NOT NULL,
  message_type text NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  observed_at bigint NOT NULL,
  source text NOT NULL,
  parent_id text NOT NULL,
  root_id text NOT NULL,
  thread_id text NOT NULL,
  deleted bigint NOT NULL,
  sensitive bigint NOT NULL,
  payload text NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);
CREATE INDEX channel_messages_time ON channel_messages (chat_id, created_at, message_id);

CREATE TABLE channel_source_updates (
  chat_id text NOT NULL,
  message_id text NOT NULL,
  revision bigint NOT NULL,
  observed_at bigint NOT NULL,
  PRIMARY KEY (chat_id, message_id),
  FOREIGN KEY (chat_id, message_id) REFERENCES channel_messages (chat_id, message_id) ON DELETE CASCADE
);
CREATE INDEX channel_source_updates_revision ON channel_source_updates (chat_id, revision);
CREATE INDEX channel_source_updates_time ON channel_source_updates (chat_id, observed_at);

CREATE TABLE channel_message_scopes (
  chat_id text NOT NULL,
  message_id text NOT NULL,
  project_id text NOT NULL,
  fence text,
  PRIMARY KEY (chat_id, message_id),
  FOREIGN KEY (chat_id, message_id) REFERENCES channel_messages (chat_id, message_id) ON DELETE CASCADE
);

-- History backfill jobs are claimed with a lease (`lease_token`, `lease_until`) that a crashed holder lets expire.
CREATE TABLE channel_sync_jobs (
  id text PRIMARY KEY,
  chat_id text NOT NULL REFERENCES channel_chats (id),
  container_type text NOT NULL,
  container_id text NOT NULL,
  state text NOT NULL,
  page_token text NOT NULL DEFAULT '',
  start_time bigint NOT NULL,
  end_time bigint NOT NULL,
  covered_until bigint NOT NULL DEFAULT 0,
  generation bigint NOT NULL DEFAULT 1,
  pages bigint NOT NULL DEFAULT 0,
  messages bigint NOT NULL DEFAULT 0,
  attempts bigint NOT NULL DEFAULT 0,
  next_attempt bigint NOT NULL DEFAULT 0,
  last_error text,
  lease_token text,
  lease_until bigint NOT NULL DEFAULT 0,
  updated_at bigint NOT NULL,
  UNIQUE (chat_id, container_type, container_id)
);

CREATE TABLE channel_sync_cursors (
  job_id text NOT NULL REFERENCES channel_sync_jobs (id),
  generation bigint NOT NULL,
  token_hash text NOT NULL,
  PRIMARY KEY (job_id, generation, token_hash)
);

CREATE TABLE channel_sync_ranges (
  job_id text NOT NULL REFERENCES channel_sync_jobs (id),
  generation bigint NOT NULL,
  start_time bigint NOT NULL,
  end_time bigint NOT NULL,
  PRIMARY KEY (job_id, generation)
);

CREATE TABLE channel_chat_summaries (
  chat_id text PRIMARY KEY REFERENCES channel_chats (id),
  revision bigint NOT NULL,
  authorization_revision bigint NOT NULL,
  through_time bigint NOT NULL,
  through_id text NOT NULL,
  sources text NOT NULL,
  payload text NOT NULL
);

CREATE TABLE channel_topic_summaries (
  id text PRIMARY KEY,
  chat_id text NOT NULL REFERENCES channel_chats (id) ON DELETE CASCADE,
  window_id text NOT NULL,
  authorization_fence text NOT NULL,
  topic_date text NOT NULL,
  start_time bigint NOT NULL,
  end_time bigint NOT NULL,
  first_message_id text NOT NULL,
  last_message_id text NOT NULL,
  window_start_time bigint NOT NULL DEFAULT 0,
  window_end_time bigint NOT NULL DEFAULT 0,
  window_first_message_id text NOT NULL DEFAULT '',
  window_last_message_id text NOT NULL DEFAULT '',
  message_count bigint NOT NULL DEFAULT 0,
  needs_refresh bigint NOT NULL DEFAULT 0,
  refresh_reason text,
  dirty_at bigint,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  payload text NOT NULL
);
CREATE INDEX channel_topic_summaries_chat_time ON channel_topic_summaries (chat_id, end_time DESC, start_time DESC, id DESC);
CREATE INDEX channel_topic_summaries_chat_window ON channel_topic_summaries (chat_id, window_id);
CREATE INDEX channel_topic_summaries_dirty ON channel_topic_summaries (chat_id, needs_refresh, start_time) WHERE needs_refresh = 1;

CREATE TABLE channel_topic_summary_state (
  chat_id text PRIMARY KEY REFERENCES channel_chats (id) ON DELETE CASCADE,
  authorization_fence text NOT NULL DEFAULT '',
  covered_time bigint NOT NULL DEFAULT 0,
  covered_message_id text NOT NULL DEFAULT '',
  dirty_from bigint,
  dirty_to bigint,
  dirty_revision bigint NOT NULL DEFAULT 0,
  last_nightly_day text,
  last_run_at bigint NOT NULL DEFAULT 0,
  last_trigger text,
  last_status text,
  last_error text,
  attempts bigint NOT NULL DEFAULT 0,
  next_attempt bigint NOT NULL DEFAULT 0,
  updated_at bigint NOT NULL DEFAULT 0
);

CREATE TABLE channel_resources (
  id text PRIMARY KEY,
  chat_id text NOT NULL,
  message_id text NOT NULL,
  kind text NOT NULL,
  project_id text NOT NULL DEFAULT '',
  fence text NOT NULL DEFAULT '',
  payload text NOT NULL,
  FOREIGN KEY (chat_id, message_id) REFERENCES channel_messages (chat_id, message_id) ON DELETE CASCADE
);
CREATE INDEX channel_resource_source ON channel_resources (chat_id, message_id);

CREATE TABLE channel_resource_data (
  resource_id text PRIMARY KEY REFERENCES channel_resources (id) ON DELETE CASCADE,
  payload text NOT NULL
);

CREATE TABLE channel_outbox_parts (
  outbox_id text NOT NULL REFERENCES channel_outbox (id) ON DELETE CASCADE,
  part bigint NOT NULL,
  payload text NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  first_attempt bigint,
  remote_id text,
  PRIMARY KEY (outbox_id, part)
);

CREATE TABLE channel_user_names (
  connector_id text NOT NULL,
  tenant text NOT NULL,
  actor_id text NOT NULL,
  name text,
  refreshed_at bigint NOT NULL,
  PRIMARY KEY (connector_id, tenant, actor_id)
);

CREATE TABLE channel_chat_rosters (
  chat_id text PRIMARY KEY,
  members text,
  refreshed_at bigint NOT NULL DEFAULT 0,
  attempted_at bigint NOT NULL DEFAULT 0,
  last_error text
);

CREATE TABLE channel_interactive_cards (
  id text PRIMARY KEY,
  connector_id text NOT NULL,
  chat_id text NOT NULL REFERENCES channel_chats (id) ON DELETE CASCADE,
  chat_type text NOT NULL,
  remote_message_id text,
  outbox_id text,
  owner_kind text NOT NULL,
  owner_id text NOT NULL,
  fence text NOT NULL,
  spec text NOT NULL,
  state text NOT NULL,
  revision bigint NOT NULL DEFAULT 1,
  expires_at bigint NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX channel_interactive_cards_message ON channel_interactive_cards (connector_id, remote_message_id);
CREATE INDEX channel_interactive_cards_chat ON channel_interactive_cards (chat_id, expires_at);

CREATE TABLE channel_service_bindings (
  id text PRIMARY KEY,
  chat_id text NOT NULL UNIQUE REFERENCES channel_chats (id),
  service_role_id text NOT NULL,
  scope text NOT NULL,
  principal_id text NOT NULL UNIQUE,
  configured_by text NOT NULL,
  participation text NOT NULL DEFAULT 'mentions',
  enabled bigint NOT NULL DEFAULT 1,
  revision bigint NOT NULL DEFAULT 1,
  migrated_from text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  owner_id text NOT NULL DEFAULT '',
  model_id text,
  prompt text,
  harness text NOT NULL DEFAULT 'pi',
  skill_bundle_ids text,
  skill_ids text,
  ssh_enabled bigint NOT NULL DEFAULT 0,
  ssh_target_ids text NOT NULL DEFAULT '[]',
  web_search bigint NOT NULL DEFAULT 1,
  permissions text
);
CREATE INDEX channel_service_binding_role ON channel_service_bindings (service_role_id);

-- One group turn per chat and source message: a second claim of the same message conflicts on the unique key.
CREATE TABLE channel_service_turns (
  id text PRIMARY KEY,
  chat_id text NOT NULL,
  binding_id text NOT NULL,
  binding_revision bigint NOT NULL,
  service_role_id text NOT NULL,
  source_message text NOT NULL,
  fence text NOT NULL,
  state text NOT NULL,
  reply text,
  error text,
  tool_calls bigint NOT NULL DEFAULT 0,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  error_detail text,
  UNIQUE (chat_id, source_message)
);
CREATE INDEX channel_service_turn_scope ON channel_service_turns (chat_id, created_at);

CREATE TABLE channel_service_events (
  sequence bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  turn_id text NOT NULL REFERENCES channel_service_turns (id) ON DELETE CASCADE,
  type text NOT NULL,
  name text NOT NULL,
  created_at bigint NOT NULL,
  call_id text,
  started_at bigint,
  ended_at bigint
);
CREATE INDEX channel_service_event_turn ON channel_service_events (turn_id, sequence);

-- Tasks a group created through delegation, so their results return to that group.
CREATE TABLE channel_service_tasks (
  task_id text PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  binding_id text NOT NULL,
  chat_id text NOT NULL,
  source_message text NOT NULL,
  command_id text NOT NULL,
  created_at bigint NOT NULL
);

CREATE TABLE channel_service_turn_messages (
  turn_id text NOT NULL,
  sequence bigint NOT NULL,
  payload text NOT NULL,
  outbox_id text,
  created_at bigint NOT NULL,
  PRIMARY KEY (turn_id, sequence)
);

CREATE TABLE channel_turn_inputs (
  turn_id text NOT NULL,
  source_event text NOT NULL,
  chat_id text NOT NULL,
  needs_reply bigint NOT NULL,
  state text NOT NULL,
  created_at bigint NOT NULL,
  injected_at bigint,
  outbox_id text,
  PRIMARY KEY (turn_id, source_event)
);
CREATE INDEX channel_turn_inputs_source ON channel_turn_inputs (source_event);
CREATE INDEX channel_turn_inputs_chat ON channel_turn_inputs (chat_id, turn_id);

CREATE TABLE channel_schedules (
  id text PRIMARY KEY,
  chat_id text NOT NULL REFERENCES channel_chats (id),
  kind text NOT NULL CHECK (kind IN ('personal','group')),
  owner_id text,
  created_by text NOT NULL,
  name text NOT NULL,
  prompt text NOT NULL,
  timezone text NOT NULL,
  cron text,
  interval_ms bigint,
  start_at bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('active','paused','deleted')),
  reason text,
  revision bigint NOT NULL,
  conversation_id text,
  next_at bigint,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX channel_schedules_due ON channel_schedules (state, next_at);
CREATE INDEX channel_schedules_chat ON channel_schedules (chat_id, created_at);

CREATE TABLE channel_schedule_runs (
  id text PRIMARY KEY,
  schedule_id text NOT NULL REFERENCES channel_schedules (id),
  logical_key text NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('timer','manual')),
  scheduled_at bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('running','completed','silent','failed','skipped')),
  error text,
  schedule_revision bigint NOT NULL,
  message_id text,
  turn_id text,
  outbox_id text,
  started_by text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (schedule_id, logical_key)
);
CREATE INDEX channel_schedule_runs_recent ON channel_schedule_runs (schedule_id, created_at);

-- Task results that go back to a chat, in commit order; only PostgreSQL holds them (no SQLite copy).
CREATE TABLE channel_task_results (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  task_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'pending',
  attempts bigint NOT NULL DEFAULT 0,
  next_attempt bigint NOT NULL DEFAULT 0,
  last_error text,
  outbox_id text,
  turn_id text,
  snapshot_key text
);
CREATE INDEX channel_task_result_pending ON channel_task_results (state, next_attempt, id);
CREATE INDEX channel_task_result_outbox ON channel_task_results (outbox_id) WHERE outbox_id IS NOT NULL;
CREATE INDEX channel_task_result_task ON channel_task_results (task_id, id);
CREATE INDEX channel_task_result_turn ON channel_task_results (turn_id) WHERE turn_id IS NOT NULL;

CREATE TABLE channel_result_cursor (
  id bigint PRIMARY KEY CHECK (id = 1),
  sequence bigint NOT NULL
);
INSERT INTO channel_result_cursor VALUES (1, 0);

-- A task that reaches (or changes) its final result queues one result row for each way it belongs to a chat: started
-- from a chat by a role, created in a private management chat, or delegated by a group assistant. Same transaction as
-- the task's update, so the result is never lost between the two. A writer holds the shared result lock until it commits:
-- the cursor advances under the exclusive one (src/channels/service.ts), so it never passes an id still uncommitted.
CREATE FUNCTION channel_task_result_rows() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('channel_task_results', 0));
  IF EXISTS (SELECT 1 FROM task_origins o JOIN channel_chats c ON c.id = o.conversation_id WHERE o.task_id = NEW.id AND o.source_kind = 'role') THEN
    INSERT INTO channel_task_results (task_id) VALUES (NEW.id);
  END IF;
  IF EXISTS (SELECT 1 FROM channel_personal_tasks WHERE task_id = NEW.id) THEN
    INSERT INTO channel_task_results (task_id) VALUES (NEW.id);
  END IF;
  IF EXISTS (SELECT 1 FROM channel_service_tasks WHERE task_id = NEW.id) THEN
    INSERT INTO channel_task_results (task_id) VALUES (NEW.id);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER channel_task_results_on_task AFTER UPDATE OF status, result, error_code ON tasks FOR EACH ROW
  WHEN (NEW.status IN ('completed','succeeded','pr_opened','cancelled','failed')
    AND (OLD.status IS DISTINCT FROM NEW.status OR OLD.result IS DISTINCT FROM NEW.result OR OLD.error_code IS DISTINCT FROM NEW.error_code))
  EXECUTE FUNCTION channel_task_result_rows();

-- The SQLite copies follow every other channel table by row version.
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['channel_credentials','channel_connectors','channel_inbox','channel_reactions','channel_sessions',
    'channel_bind_requests','channel_oauth_links','channel_outbox','channel_control_operations','channel_chats','channel_audiences',
    'channel_employee_grants','channel_personal_owners','channel_personal_tasks','channel_messages','channel_source_updates',
    'channel_message_scopes','channel_sync_jobs','channel_sync_cursors','channel_sync_ranges','channel_chat_summaries',
    'channel_topic_summaries','channel_topic_summary_state','channel_resources','channel_resource_data','channel_outbox_parts',
    'channel_user_names','channel_chat_rosters','channel_interactive_cards','channel_service_bindings','channel_service_turns',
    'channel_service_events','channel_service_tasks','channel_service_turn_messages','channel_turn_inputs','channel_schedules',
    'channel_schedule_runs']
  LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN mirror_version bigint NOT NULL DEFAULT 0', relation);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION mirror_version_bump()',
      relation || '_mirror_version', relation);
  END LOOP;
END $$;
