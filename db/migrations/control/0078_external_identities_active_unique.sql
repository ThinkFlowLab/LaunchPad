-- Narrow external_identities uniqueness to non-revoked bindings so unlinking truly releases
-- ownership of an external actor while keeping active/pending identities strictly unique.
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'external_identities'::regclass
      AND contype = 'u'
  LOOP
    EXECUTE format('ALTER TABLE external_identities DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS external_identities_active_subject
  ON external_identities (provider, host, connector, external_tenant, external_actor)
  WHERE status <> 'revoked';

-- Revoke any pre-upgrade personal GitHub delegations still pointing at an already-revoked GitHub identity.
UPDATE personal_github_delegations d
SET status = 'revoked',
    credentials = NULL,
    revoked_at = COALESCE(d.revoked_at, now()),
    updated_at = now()
WHERE d.status <> 'revoked'
  AND (
    (d.identity_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM external_identities e
      WHERE e.id = d.identity_id AND e.status = 'revoked'
    ))
    OR (
      EXISTS (
        SELECT 1 FROM external_identities e
        WHERE e.principal_id = d.principal_id
          AND e.provider = 'github'
          AND e.host = 'github.com'
          AND e.external_actor = d.github_user_id
          AND e.status = 'revoked'
      )
      AND NOT EXISTS (
        SELECT 1 FROM external_identities e
        WHERE e.principal_id = d.principal_id
          AND e.provider = 'github'
          AND e.host = 'github.com'
          AND e.external_actor = d.github_user_id
          AND e.status <> 'revoked'
      )
    )
  );
