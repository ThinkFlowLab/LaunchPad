-- The reads of review and dispatch that left their SQLite copies (design/postgresql W11d).
--
-- The bot PR patrol reads the newest decided events of a PR's thread for every open bot PR it inspects. SQLite served
-- that from dispatch_events_thread (thread_key, state, created_at); PostgreSQL only indexed a thread's pending and
-- dispatching events (dispatch_events_thread_head), so the read walked every event of the repository.
CREATE INDEX dispatch_events_thread ON dispatch_events (thread_key, state, created_at, seq);
