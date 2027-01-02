// What the platform does over and over by itself: patrols, and the automatic runs of a rule someone set up. These rows are
// written in such numbers that the newest hundred can hold nothing else, so the audit list leaves them out unless asked.
// An automatic action that changes who may do what, merges, publishes or deletes is not routine.
export const routineAuditActions = [
  'review.pruning.inspected',
  'actions_schedule_guard.dispatched', 'actions_schedule_guard.late_cancelled', 'actions_schedule_guard.late_preserved',
  'bot_pr.branch_cleanup_skipped', 'bot_pr.branch_cleanup_blocked', 'bot_pr.branch_cleanup_deferred', 'bot_pr.branch_cleanup_backfilled', 'bot_pr.branch_already_deleted',
  'task.event_woken', 'task.event_delivery_deferred', 'task.background_command',
  'event_trigger.fired', 'event_trigger.dispatched_ai', 'event_trigger.script_done',
  'repository.board.data_saved', 'repository.board.oidc_uploaded', 'repository.board.task_data_written', 'repository.board.report_draft_synced',
] as const;

/** Matches the `user_id` of a row no person wrote. The same action done by a person (an inspection run by hand) is always listed. */
export const automaticAuditActor = '^(system|framework|task|script|service|oidc|role)(:|$)';
