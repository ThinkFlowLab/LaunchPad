-- The application no longer has SQLite copies to keep in sync.
DO $remove_mirror$
DECLARE
    item record;
BEGIN
    FOR item IN
        SELECT t.tgname, t.tgrelid::regclass AS relation
        FROM pg_trigger t
        WHERE t.tgfoid = 'public.mirror_version_bump()'::regprocedure AND t.tgparentid = 0
        ORDER BY t.tgrelid, t.tgname
    LOOP
        EXECUTE format('DROP TRIGGER %I ON %s', item.tgname, item.relation);
    END LOOP;

    FOR item IN
        SELECT a.attrelid::regclass AS relation
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
          AND a.attname = 'mirror_version' AND NOT a.attisdropped AND a.attinhcount = 0
        ORDER BY a.attrelid
    LOOP
        EXECUTE format('ALTER TABLE %s DROP COLUMN mirror_version', item.relation);
    END LOOP;
END
$remove_mirror$;

DROP FUNCTION mirror_version_bump();
DROP SEQUENCE mirror_version_seq;
