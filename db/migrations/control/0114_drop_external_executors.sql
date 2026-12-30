-- Drop the retired external executors subsystem tables (Webhook forwarding, external token broker, and external event feed)
-- and remove its platform setting. Historical migrations remain untouched; all statements are idempotent.

DROP TABLE IF EXISTS external_deliveries;
DROP TABLE IF EXISTS external_subscriptions;
DROP TABLE IF EXISTS external_event_cursors;
DROP TABLE IF EXISTS external_grants;
DROP TABLE IF EXISTS external_events;
DROP TABLE IF EXISTS external_clients;

DELETE FROM settings WHERE key = 'external_token_audience';
