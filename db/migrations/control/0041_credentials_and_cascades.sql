-- An app ticket can change without any change to the connector.
CREATE TRIGGER channel_credentials_view_notify AFTER INSERT OR DELETE OR UPDATE OF sealed ON channel_credentials
  FOR EACH ROW EXECUTE FUNCTION credential_view_notify('c');

-- Cascades must find all children, including completed work excluded from partial queue indexes.
CREATE INDEX external_deliveries_source_fk ON external_deliveries(source_id);
CREATE INDEX external_events_source_fk ON external_events(source_id);
CREATE INDEX task_child_events_child_fk ON task_child_events(child_id);
CREATE INDEX worktree_bindings_worktree_fk ON worktree_bindings(repository_id, worktree_id);
CREATE INDEX environment_operations_repo_fk ON environment_operations(repository_id);
CREATE INDEX event_subscriptions_repo_fk ON event_subscriptions(repository_id);
CREATE INDEX caretaking_goal_snapshots_repo_fk ON project_caretaking_goal_snapshots(repository_id);
CREATE INDEX release_preflights_repo_fk ON release_preflights(repository_id);
CREATE INDEX policy_environment_operations_repo_fk ON policy_environment_operations(repository_id);
CREATE INDEX ssh_targets_project_fk ON ssh_targets(owner_project);
CREATE INDEX ssh_targets_jump_fk ON ssh_targets(jump_id);
CREATE INDEX ssh_target_projects_target_fk ON ssh_target_projects(target_id);
CREATE INDEX skill_candidate_evals_set_fk ON skill_candidate_evals(set_id);
CREATE INDEX github_write_claims_write_fk ON github_write_claims(write_id);
