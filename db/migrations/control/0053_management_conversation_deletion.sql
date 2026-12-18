-- Deleting a management conversation (#56). A deleted conversation leaves a tombstone row and nothing else: its messages,
-- events, model request bodies, own tasks, harness sessions, feedback and files are gone, while the billing facts of its
-- model requests and the audit of the commands it started stay. The row itself is kept so that a repeat delete, an audit
-- and a foreign key from a ledger row all still resolve; `deleted_at` is what every reader filters on.

ALTER TABLE management_conversations ADD COLUMN deleted_at timestamptz;
-- Bumped by the deletion, so a reader that held the row before it can tell that what it reads is no longer current.
ALTER TABLE management_conversations ADD COLUMN lifecycle_revision bigint NOT NULL DEFAULT 0;

-- A topic has one live conversation per person and scope. A deleted one no longer holds its topic: the next open of the
-- topic creates a new conversation instead of resuming the tombstone. The insert's ON CONFLICT inference and the lookup
-- that resumes a topic use the same predicate.
DROP INDEX management_conversations_topic;
CREATE UNIQUE INDEX management_conversations_topic ON management_conversations(principal_id, scope, topic_key)
  WHERE topic_key IS NOT NULL AND deleted_at IS NULL;

-- The console's conversation list reads a person's live conversations in activity order.
CREATE INDEX management_conversations_live ON management_conversations(principal_id, created_at DESC) WHERE deleted_at IS NULL;

-- The removal of what a tombstoned conversation left outside its row (trajectory files, tool result files, feedback
-- payloads) cannot commit with the rows, so it is recorded here and retried until it completes.
CREATE TABLE management_conversation_purges (
  conversation_id text PRIMARY KEY REFERENCES management_conversations(id),
  state text NOT NULL CHECK (state IN ('pending','retry','completed')),
  -- The feedback entries whose payload files this purge still has to remove; their rows are already gone.
  payload_ids text[] NOT NULL DEFAULT '{}',
  -- The conversation's message ids, read before its messages went: a pass that runs after a late writer put rows back
  -- still reaches the rows that are keyed by a message.
  message_ids text[] NOT NULL DEFAULT '{}',
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX management_conversation_purges_due ON management_conversation_purges(next_attempt_at) WHERE state <> 'completed';
