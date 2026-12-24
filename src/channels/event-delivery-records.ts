import type { Json } from '../core/security.js';
import type { EventFilterDecision, PersonalMatchReason } from '../events/index.js';
import type { IdentityView } from '../identity/directory.js';
import type { Row } from '../storage/database.js';
import type { EventCallbackItemInput } from './event-filter.js';

type ProjectDirectory = Pick<IdentityView, 'project'>;

function parseJsonArrayStrings(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string');
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

// A direct notification can combine several events. Its history describes the last one.
export function renderOutboxDelivery(directory: ProjectDirectory, row: Row): Json {
  let payload: Json = {};
  try { payload = JSON.parse(String(row.payload || '{}')) as Json; } catch {}
  const events = Array.isArray(payload.events) ? (payload.events as Json[]) : [];
  const latestEv = events.at(-1) as Json | undefined;
  const evidence = (latestEv?.evidence && typeof latestEv.evidence === 'object' ? latestEv.evidence : {}) as Json;
  const repo = directory.project(String(row.project_id));
  const state = String(row.state ?? 'pending');
  const lastError = row.last_error ? String(row.last_error) : null;
  const deliverAfter = Math.max(
    Number(row.next_attempt ?? 0),
    Number(row.profile_deferred_until ?? 0),
    Number(row.policy_deferred_until ?? 0),
  );
  return {
    id: row.id,
    subscription_id: row.subscription_id,
    project_id: row.project_id,
    repository: String(evidence.repository ?? repo?.full_name ?? row.project_id),
    event_type: String(latestEv?.type ?? 'notification'),
    dedup_key: row.logical_key,
    incident: row.incident ?? null,
    parent_id: row.parent_id ?? null,
    state,
    batch_id: null,
    reason: lastError,
    error: ['dead', 'unknown', 'blocked', 'failed'].includes(state) ? lastError : null,
    match_reasons: parseJsonArrayStrings(latestEv?.match_reasons),
    script_decision: latestEv?.script_decision ?? null,
    script_reason: latestEv?.script_reason ?? null,
    script_tags: parseJsonArrayStrings(latestEv?.script_tags),
    script_error_code: latestEv?.script_error_code ?? null,
    script_error_line: latestEv?.script_error_line != null ? Number(latestEv.script_error_line) : null,
    script_error_fingerprint: null,
    deliver_after: deliverAfter,
    profile_deferred_until: Number(row.profile_deferred_until ?? 0),
    policy_deferred_until: Number(row.policy_deferred_until ?? 0),
    delivery_class: row.delivery_class ?? 'legacy_unknown',
    attempts: Number(row.attempts ?? 0),
    manual_retries: Number(row.manual_retries ?? 0),
    turn_id: null,
    message_id: row.remote_message_id ?? null,
    outbox_id: row.id,
    remote_message_id: row.remote_message_id ?? null,
    can_retry: state === 'dead' || state === 'unknown',
    title: evidence.title ?? evidence.display_title ?? evidence.workflow_run_name ?? evidence.tag_name ?? row.incident ?? null,
    html_url: evidence.html_url ?? evidence.console_url ?? null,
    created_at: Number(row.created_at),
    sent_at: row.sent_at != null ? Number(row.sent_at) : null,
    updated_at: Number(row.sent_at ?? row.created_at),
  };
}

export function renderAssistantDelivery(directory: ProjectDirectory, row: Row): Json {
  let payload: Json = {};
  try { payload = JSON.parse(String(row.event_payload || '{}')) as Json; } catch {}
  const repo = directory.project(String(row.project_id));
  return {
    id: row.id,
    subscription_id: row.subscription_id,
    project_id: row.project_id,
    repository: String(payload.repository ?? repo?.full_name ?? row.project_id),
    event_type: row.event_type,
    dedup_key: row.dedup_key,
    state: row.state,
    batch_id: row.batch_id ?? null,
    reason: row.reason ?? null,
    error: row.error ?? null,
    match_reasons: parseJsonArrayStrings(row.match_reasons),
    script_decision: row.script_decision ?? null,
    script_reason: row.script_reason ?? null,
    script_tags: parseJsonArrayStrings(row.script_tags),
    script_error_code: row.script_error_code ?? null,
    script_error_line: row.script_error_line != null ? Number(row.script_error_line) : null,
    script_error_fingerprint: row.script_error_fingerprint ?? null,
    deliver_after: Number(row.deliver_after),
    attempts: Number(row.attempts ?? 0),
    turn_id: row.turn_id ?? null,
    message_id: row.message_id ?? null,
    outbox_id: row.outbox_id ?? null,
    title: payload.title ?? payload.display_title ?? payload.workflow_run_name ?? payload.tag_name ?? null,
    html_url: payload.html_url ?? payload.console_url ?? null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

// The caller has already checked access. Keep every authorized event in batch order.
export function parseBatchEvents(directory: ProjectDirectory, items: Row[]): EventCallbackItemInput[] {
  return items.map(item => {
    let payload: Json = {};
    try { payload = JSON.parse(String(item.event_payload || '{}')) as Json; } catch {}
    const repo = directory.project(String(item.project_id));
    const matchReasons = parseJsonArrayStrings(item.match_reasons) as PersonalMatchReason[];
    return {
      event_type: String(item.event_type),
      repository: String(payload.repository ?? repo?.full_name ?? item.project_id),
      dedup_key: String(item.dedup_key),
      created_at: Number(item.created_at),
      payload,
      ...(matchReasons.length ? { match_reasons: matchReasons } : {}),
      script_decision: (item.script_decision ?? null) as EventFilterDecision | null,
      script_reason: item.script_reason ? String(item.script_reason) : null,
      script_tags: parseJsonArrayStrings(item.script_tags),
      script_error_code: item.script_error_code ? String(item.script_error_code) : null,
      script_error_line: item.script_error_line != null ? Number(item.script_error_line) : null,
    };
  });
}
