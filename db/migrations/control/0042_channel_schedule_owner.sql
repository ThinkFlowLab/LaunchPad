-- Old rows without an owner predate live engine claims; only these and confirmed orphans are interrupted.
ALTER TABLE channel_schedule_runs ADD COLUMN engine_owner text;
CREATE INDEX channel_schedule_running ON channel_schedule_runs(schedule_id) WHERE state='running';
