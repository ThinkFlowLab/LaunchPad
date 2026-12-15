-- Native one-shot channel schedules (run_at) and terminal completed state.
ALTER TABLE channel_schedules ADD COLUMN IF NOT EXISTS run_at bigint;
ALTER TABLE channel_schedules DROP CONSTRAINT IF EXISTS channel_schedules_state_check;
ALTER TABLE channel_schedules ADD CONSTRAINT channel_schedules_state_check
  CHECK (state IN ('active','paused','completed','deleted'));
