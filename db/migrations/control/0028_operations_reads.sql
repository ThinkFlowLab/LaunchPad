-- The reads of memory, the public board, metrics, models, the cluster, caretaking, schedules, onboarding, rules, feedback
-- and storage that left their SQLite copies (design/postgresql W11f).

-- The catalog functions (src/models/catalog.ts) read an in-memory view of the catalog snapshot and of each model's
-- catalog choice, manual price and identity, because every model request reads them. A write of these tables tells the
-- other control planes to read the view again; the writing process reads it once its own transaction commits.
CREATE FUNCTION model_catalog_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('model_catalog', '');
  RETURN NULL;
END $$;
CREATE TRIGGER models_catalog_notify AFTER INSERT OR UPDATE OR DELETE ON models FOR EACH STATEMENT EXECUTE FUNCTION model_catalog_notify();
CREATE TRIGGER model_pricing_catalog_notify AFTER INSERT OR UPDATE OR DELETE ON model_pricing FOR EACH STATEMENT EXECUTE FUNCTION model_catalog_notify();
CREATE TRIGGER model_catalog_overrides_notify AFTER INSERT OR UPDATE OR DELETE ON model_catalog_overrides FOR EACH STATEMENT EXECUTE FUNCTION model_catalog_notify();
CREATE TRIGGER model_catalog_snapshot_notify AFTER UPDATE ON model_catalog_snapshot FOR EACH STATEMENT EXECUTE FUNCTION model_catalog_notify();
