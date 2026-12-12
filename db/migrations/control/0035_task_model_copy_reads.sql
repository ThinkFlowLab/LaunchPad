-- The reads of tasks, models, the model ledger, dispatch events, deliveries and schedules that left their SQLite copies
-- (design/postgresql W12c).

-- The model catalog view (src/models/catalog.ts) holds each model's project grants too, which the synchronous checks of
-- roles, service roles and channels read: a grant written by another control plane reloads it like a model write does.
CREATE TRIGGER model_projects_catalog_notify AFTER INSERT OR UPDATE OR DELETE ON model_projects FOR EACH STATEMENT EXECUTE FUNCTION model_catalog_notify();
