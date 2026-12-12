-- A topic key names the management conversation the console opens for one subject (an overview finding) and resumes on
-- the next visit. A principal has at most one conversation per scope and topic, so two first requests for the same topic
-- cannot open two conversations; conversations without a topic stay unlimited.
ALTER TABLE management_conversations ADD COLUMN topic_key text;
CREATE UNIQUE INDEX management_conversations_topic ON management_conversations(principal_id, scope, topic_key) WHERE topic_key IS NOT NULL;
