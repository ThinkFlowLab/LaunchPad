import type { ActorContext } from '../identity/authorization.js';
import type { Json } from '../core/security.js';
import { PLATFORM_ALERT_EVENT_TYPES } from '../events/types.js';
import type { PersonalEventFilters } from '../events/personal-filters.js';
import type { ChannelEventFilters, DeliveryMode, ProjectScope, QuietPolicy } from '../channels/event-catalog.js';

// project.daily left with the daily report plans (#1027): a scheduled summary in Feishu is a timer on that chat now.
// Single source of truth lives in `src/events/types.ts` (`PLATFORM_ALERT_EVENT_TYPES`).
export const eventTypes = PLATFORM_ALERT_EVENT_TYPES;
export interface Limits {
  concurrency: number; runtime_ms: number; runs: number; model_calls: number; cost_micros: number;
  retries: number; manual_retries: number; notifications_per_minute: number;
}
export const defaultLimits: Limits = { concurrency: 1, runtime_ms: 60000, runs: 100, model_calls: 0, cost_micros: 0, retries: 3, manual_retries: 1, notifications_per_minute: 10 };
export interface Plan {
  name: string; kind: 'personal' | 'project'; actor_id: string; owner_id: string; maintainer_id: string;
  workflow: string; parameters: Json; timezone: string; cron?: string; interval_ms?: number;
  start_at: number; end_at?: number; enabled: boolean; misfire: 'skip' | 'once'; grace_ms: number;
  limits: Limits;
}
export interface SubscriptionSpec {
  name: string;
  destination_id: string;
  delivery_mode?: DeliveryMode;
  project_scope?: ProjectScope;
  prompt?: string;
  filter_script?: string | null;
  filters?: ChannelEventFilters;
  personal_filters?: PersonalEventFilters;
  events: string[];
  projects: string[];
  aggregate_ms: number;
  cooldown_ms?: number;
  timezone: string;
  quiet_start?: string;
  quiet_end?: string;
  quiet_policy?: QuietPolicy;
  max_triggers_per_day?: number;
  max_script_error_escalations_per_day?: number;
  enabled: boolean;
}
export interface ControlledTrigger {
  schedule_id?: string; occurrence_id: string; run_id: string; project_id: string; tenant_id: string; workflow: string;
  parameters: Json; logical_at: number; source: string; authorization_revision: number; config: Json;
}
/** Dispatch is a short PostgreSQL transaction, the occurrence's. A handler must persist its idempotent business run in it
 * (its writes join the transaction) and change nothing outside the database there: the transaction may be run again.
 * Network/model/tool actions belong to that business service, which must invoke guard before each action.
 * No production development or release handler is installed until its owning module implements this contract. */
export interface TriggerDispatch { run_id: string; state: string; committed?: () => Promise<void> }
export interface TriggerHandler {
  capability: string;
  // committed: what the handler does once the transaction is committed (work outside the database, such as waking a worker).
  dispatch(trigger: ControlledTrigger, actor: ActorContext, guard: () => void): TriggerDispatch | Promise<TriggerDispatch>;
}
export interface ActionUsage { model_calls?: number; cost_micros?: number; }
