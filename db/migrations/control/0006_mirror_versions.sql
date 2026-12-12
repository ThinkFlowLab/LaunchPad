-- Row versions for keyed SQLite copies (design/postgresql W2 §2.2), only while domains still on SQLite read a moved
-- table through its copy; removed with SQLite (W11). A table a keyed copy follows has a `mirror_version` column and
-- the trigger below: every insert and update takes a new value, so a copy that recorded an older version reads the
-- row again. Writers need not set it.
CREATE SEQUENCE mirror_version_seq;

CREATE FUNCTION mirror_version_bump() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.mirror_version := nextval('mirror_version_seq');
  RETURN NEW;
END
$$;
