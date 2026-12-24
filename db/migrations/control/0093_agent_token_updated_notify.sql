-- Announce scope, project-list, or expiry updates on personal Agent API tokens so every
-- control-plane process refreshes active WS/SSE streams and invalidates stale in-flight actors.
CREATE FUNCTION agent_api_token_updated() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('agent_token_updated', NEW.id);
  RETURN NULL;
END$$;
CREATE TRIGGER agent_api_tokens_updated
  AFTER UPDATE OF scopes, project_ids, expires_at ON agent_api_tokens
  FOR EACH ROW
  WHEN (OLD.scopes IS DISTINCT FROM NEW.scopes
    OR OLD.project_ids IS DISTINCT FROM NEW.project_ids
    OR OLD.expires_at IS DISTINCT FROM NEW.expires_at)
  EXECUTE FUNCTION agent_api_token_updated();
