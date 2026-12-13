-- Session identity is the binding id. A turn id is local to a binding and may recur in legacy sessions.
ALTER TABLE service_harness_sessions DROP CONSTRAINT service_harness_sessions_turn_id_key;
