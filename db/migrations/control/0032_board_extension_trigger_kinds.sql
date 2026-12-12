-- A custom board tab is also rebuilt after board data arrives: from a GitHub Actions OIDC upload (oidc_ingest) or from a
-- task's write_board_data tool call (task_board_data). Its run rows record those trigger kinds too.
ALTER TABLE public_board_extension_runs DROP CONSTRAINT public_board_extension_runs_trigger_kind_check;
ALTER TABLE public_board_extension_runs ADD CONSTRAINT public_board_extension_runs_trigger_kind_check
  CHECK (trigger_kind IN ('webhook', 'schedule', 'manual', 'assistant', 'oidc_ingest', 'task_board_data'));
