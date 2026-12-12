-- The reads of accounts, installations, project configuration and management that left their SQLite copies
-- (design/postgresql W12d).

-- The engine instance removing the project (src/projects/removal.ts), NULL otherwise. Whatever starts work for a project
-- (a claim, an environment operation, a binding of the project computer) first locks its row FOR SHARE in its own
-- transaction and refuses a marked project. Setting the marker locks the row FOR NO KEY UPDATE, which waits for those
-- share locks: work that locked the row first has committed by the time the removal looks for work to stop, and work
-- that comes later sees the marker.
ALTER TABLE repositories ADD COLUMN removing_by text;

-- The credential redactor (src/core/redaction.ts) is synchronous: it reads the sealed account credentials, webhook entry
-- secrets and project secret values from an in-memory view (src/core/credential-view.ts). A row any process writes tells
-- the others which row to read again: `a:<account>`, `e:<endpoint>` or `s:<variable>`. Only the columns the view holds
-- notify: an account's rename or a variable's description does not.
CREATE FUNCTION credential_view_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('credential_view', TG_ARGV[0] || ':' || (CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END));
  RETURN NULL;
END $$;
CREATE TRIGGER accounts_credential_view_notify AFTER INSERT OR DELETE OR UPDATE OF credentials ON accounts
  FOR EACH ROW EXECUTE FUNCTION credential_view_notify('a');
CREATE TRIGGER endpoints_credential_view_notify AFTER INSERT OR DELETE OR UPDATE OF secret ON endpoints
  FOR EACH ROW EXECUTE FUNCTION credential_view_notify('e');
CREATE TRIGGER project_secret_variables_credential_view_notify
  AFTER INSERT OR DELETE OR UPDATE OF repository_id, is_secret, has_value, value_sealed ON project_secret_variables
  FOR EACH ROW EXECUTE FUNCTION credential_view_notify('s');

-- Whether an installation still lets the control plane act for a repository (`executionDenials`,
-- src/installations/archive.ts) reads every listing of the repository, removed ones too (it prefers a present one), so
-- the index on present listings alone cannot serve it. The schedule guard asks for every enabled project at each tick.
DROP INDEX installation_repositories_repository;
CREATE INDEX installation_repositories_repository ON installation_repositories (repository_id);
