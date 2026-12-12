-- Platform settings an administrator changes (src/app/platform-settings.ts). The SQLite key-value table of the same
-- name also held per-project configuration, migration markers and job cursors; those move to their own domains.
CREATE TABLE settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);
