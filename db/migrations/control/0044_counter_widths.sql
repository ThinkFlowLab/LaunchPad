-- Match the widths of the source authorization revisions and model ledger.
ALTER TABLE task_origins ALTER COLUMN authorization_revision TYPE bigint;
ALTER TABLE management_commands ALTER COLUMN authorization_revision TYPE bigint;
ALTER TABLE management_messages ALTER COLUMN authorization_revision TYPE bigint;
ALTER TABLE skill_candidate_eval_usage
  ALTER COLUMN duration_ms TYPE bigint,
  ALTER COLUMN input_tokens TYPE bigint,
  ALTER COLUMN output_tokens TYPE bigint,
  ALTER COLUMN cached_input_tokens TYPE bigint;
