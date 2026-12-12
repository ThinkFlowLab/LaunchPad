-- The reads of projects, service roles and the cluster that left their SQLite copies (design/postgresql W11e3).

-- The node hub reads compute nodes and repository node bindings from an in-memory view (src/cluster/view.ts) on every
-- message and project call. A row any process writes tells the others which row to read again: `n:<node id>` or
-- `b:<repository id>`. A statement that changes no row (a heartbeat finding no offline binding) notifies nothing.
CREATE FUNCTION cluster_view_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('cluster_view', TG_ARGV[0] || ':' || (to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END) ->> TG_ARGV[1]));
  RETURN NULL;
END $$;
CREATE TRIGGER compute_nodes_view_notify AFTER INSERT OR UPDATE OR DELETE ON compute_nodes
  FOR EACH ROW EXECUTE FUNCTION cluster_view_notify('n', 'id');
CREATE TRIGGER repository_node_bindings_view_notify AFTER INSERT OR UPDATE OR DELETE ON repository_node_bindings
  FOR EACH ROW EXECUTE FUNCTION cluster_view_notify('b', 'repository_id');

-- The SSH grants check their targets on every request, and the credential redactor reads their sealed secrets, from an
-- in-memory view (src/projects/ssh-view.ts). The tables are small: a write of either tells the others to read both again.
CREATE FUNCTION ssh_targets_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('ssh_targets', '');
  RETURN NULL;
END $$;
CREATE TRIGGER ssh_targets_view_notify AFTER INSERT OR UPDATE OR DELETE ON ssh_targets
  FOR EACH STATEMENT EXECUTE FUNCTION ssh_targets_notify();
CREATE TRIGGER ssh_target_projects_view_notify AFTER INSERT OR UPDATE OR DELETE ON ssh_target_projects
  FOR EACH STATEMENT EXECUTE FUNCTION ssh_targets_notify();
