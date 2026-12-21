-- Web console image attachments of the management assistant (#56, sections 3.1 and 3.2). An upload is a row of its own
-- from the moment it is accepted; sending a message binds the resources it names to that message in the message's own
-- transaction, and a bound resource is never bound again. The bytes are sealed files under management-resources/ named
-- by the id alone: nothing of the file name or of the bytes reaches a path, a log or a trajectory.

CREATE TABLE management_resources (
  id text PRIMARY KEY,
  -- The conversation the upload was made in; a resource belongs to one principal and one conversation.
  conversation_id text NOT NULL REFERENCES management_conversations(id),
  -- Null while the upload has not been sent; a resource the sweep may remove.
  message_id text REFERENCES management_messages(id),
  principal_id text NOT NULL,
  tenant_id text NOT NULL DEFAULT '',
  origin text NOT NULL CHECK (origin IN ('user_upload')),
  kind text NOT NULL CHECK (kind IN ('image')),
  -- The sanitized display name only, never a path.
  filename text NOT NULL,
  -- What the magic bytes said, never what the request declared.
  mime text NOT NULL,
  bytes bigint NOT NULL CHECK (bytes >= 0),
  sha256 text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending','ready','failed')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- When an unbound resource is swept; a bound resource is kept with its conversation.
  expires_at timestamptz NOT NULL
);

-- A message's attachments, read with the message in history and in the turn's context.
CREATE INDEX management_resources_message ON management_resources(message_id) WHERE message_id IS NOT NULL;
-- What a conversation owns: the purge of a deleted conversation, and whether a turn offers the image tool.
CREATE INDEX management_resources_conversation ON management_resources(conversation_id);
-- What a person has not sent yet: the quota of their uploads.
CREATE INDEX management_resources_unbound ON management_resources(principal_id) WHERE message_id IS NULL;
-- The expiry sweep's due rows.
CREATE INDEX management_resources_expiry ON management_resources(expires_at) WHERE message_id IS NULL;

-- A purge cannot remove the sealed files in the transaction that removes the rows, so the ids it still has to remove
-- are recorded with the job and retried with it (src/management/purge.ts).
ALTER TABLE management_conversation_purges ADD COLUMN resource_ids text[] NOT NULL DEFAULT '{}';
