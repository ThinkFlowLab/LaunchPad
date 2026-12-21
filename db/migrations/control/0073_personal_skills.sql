-- Extend the versioned skill library with strictly owner-isolated personal skills (scope_kind = 'personal').
ALTER TABLE skills ADD COLUMN IF NOT EXISTS owner_principal_id text;

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'skills'::regclass
      AND contype = 'c'
  LOOP
    EXECUTE format('ALTER TABLE skills DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE skills ADD CONSTRAINT skills_scope_check CHECK (
  (scope_kind = 'builtin' AND repository_id IS NULL AND owner_principal_id IS NULL AND origin = 'builtin')
  OR (scope_kind = 'project' AND repository_id IS NOT NULL AND owner_principal_id IS NULL AND origin IN ('repository', 'console'))
  OR (scope_kind = 'personal' AND repository_id IS NULL AND owner_principal_id IS NOT NULL AND origin = 'personal')
);

CREATE UNIQUE INDEX IF NOT EXISTS skills_personal_owner_slug
  ON skills(owner_principal_id, slug)
  WHERE scope_kind = 'personal';

CREATE INDEX IF NOT EXISTS skills_personal_owner
  ON skills(owner_principal_id)
  WHERE owner_principal_id IS NOT NULL;
