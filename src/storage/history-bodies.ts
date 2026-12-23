import type { Store } from './database.js';
import { taskCandidateBlobs } from './task-payload-blobs.js';
import { TrajectoryError } from './trajectories.js';

export const historyBodyTypes = ['candidate', 'role_input', 'tool_observation', 'acceptance_evidence', 'role_run_event', 'artifact_content'] as const;
export const historyBodyTypesSql = historyBodyTypes.map(type => "'" + type + "'").join(',');
export const inlineHistoryBytes = 2048;
const types = new Set<string>(historyBodyTypes);
const prefix = '{"$historyBody":';
type Field = string | number | boolean | null;
type HistorySize = { characters: number; utf16?: number; candidateRefSize?: number };
type HistoryHeader = HistorySize & { $historyBody: string; fields: Record<string, Field> };

function parse(raw: string): any {
  try { return JSON.parse(raw); } catch { return null; }
}

function header(raw: string): HistoryHeader | null {
  if (!raw.startsWith(prefix)) return null;
  const value = parse(raw);
  return typeof value?.$historyBody === 'string' && /^[a-f0-9]{64}$/.test(value.$historyBody)
    && Number.isSafeInteger(value.characters) && value.fields && typeof value.fields === 'object' ? value : null;
}

function field(value: any, key: string): Field {
  if (key === 'observation_error') return Boolean(value?.observation?.data?.error ?? value?.observation?.error);
  const item: unknown = value?.[key];
  if (item === null || typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') return item;
  return item === undefined ? null : JSON.stringify(item);
}

export const ROLE_EVENT_TEXT_PREVIEW_CHARS = 1000;

/** Stable, bounded identity of visible model text, ignoring whitespace differences between block joins. */
export function modelTextIdentity(text: string): string {
  const value = String(text ?? '').replace(/\s+/g, '');
  let fnv = 0x811c9dc5, djb = 5381;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    fnv ^= code;
    fnv = Math.imul(fnv, 0x01000193) >>> 0;
    djb = (Math.imul(djb, 33) + code) >>> 0;
  }
  return `${fnv.toString(16).padStart(8, '0')}${djb.toString(16).padStart(8, '0')}:${value.length}`;
}

/** Shared failure classifier for role_run_event payloads (result/output/rawOutput objects and top-level flags). */
export function roleEventResultFailure(data: any): boolean {
  if (!data || typeof data !== 'object') return false;
  if (data.isError === true || data.is_error === true || data.failed === true || data.status === 'failed' || data.status === 'error') return true;
  for (const key of ['result', 'output', 'rawOutput']) {
    const item = data[key];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    if (item.error !== undefined && item.error !== null && item.error !== false && item.error !== '') return true;
    if (item.isError === true || item.is_error === true || item.failed === true) return true;
  }
  return false;
}

/** Filterable fields of a stored role_run_event header; the event body itself remains in the blob. */
function roleEventField(value: any, key: string): Field {
  const data = value && typeof value === 'object' && value.data && typeof value.data === 'object' && !Array.isArray(value.data) ? value.data : {};
  if (key === 'event_harness_event') return typeof data.harness_event === 'string' ? data.harness_event : null;
  if (key === 'event_name') return typeof data.name === 'string' ? data.name : typeof data.title === 'string' ? data.title : null;
  if (key === 'event_call_id') return typeof data.call_id === 'string' ? data.call_id : typeof data.callId === 'string' ? data.callId : typeof data.toolCallId === 'string' ? data.toolCallId : null;
  if (key === 'event_status') return typeof data.status === 'string' ? data.status : null;
  if (key === 'event_is_error') return roleEventResultFailure(data);
  if (key === 'event_has_text') return typeof data.text === 'string' && data.text.trim() ? true : null;
  if (key === 'event_text_preview') {
    const text = typeof data.text === 'string' ? data.text : '';
    return text.trim() ? text.slice(0, ROLE_EVENT_TEXT_PREVIEW_CHARS) : null;
  }
  if (key === 'event_text_hash') return typeof data.text === 'string' && data.text ? modelTextIdentity(data.text) : null;
  return null;
}

/** A filterable field of a timeline body, inline or a header's; it never reads a referenced body (task_history_field in SQL). */
export function historyBodyField(raw: unknown, key: unknown): string | number | null {
  if (typeof raw !== 'string' || typeof key !== 'string') return null;
  const stored = header(raw);
  const value = stored ? stored.fields[key] ?? null : field(parse(raw), key);
  return typeof value === 'boolean' ? Number(value) : value;
}

// SQL fragments over task_history.data, in PostgreSQL.
const historyBodyReferenceSql = "substr(data,1," + prefix.length + ")='" + prefix + "'";
/** Count the original characters without reading the body from a blob. */
export const historyBodyCharactersSql =
  "CASE WHEN " + historyBodyReferenceSql + " THEN (task_history_json(data) ->> 'characters')::bigint ELSE length(data) END";

/** Preview the same rows before and after migration without opening files for a list. */
export const historyBodyNeedsSourceSql = historyBodyReferenceSql
  + " OR (type IN (" + historyBodyTypesSql + ") AND octet_length(data)>" + inlineHistoryBytes + ")";

export const historyBodySize = (raw: string): HistorySize | null => header(raw);

export function historyBody(store: Store, raw: string): string {
  const stored = header(raw);
  if (!stored) return raw;
  const text = store.trajectories.getBlob(stored.$historyBody);
  if (typeof text !== 'string') throw new TrajectoryError('trajectory_corrupt', 'invalid task history body');
  return text;
}

export async function storeHistoryBody(store: Store, repository: string, type: string, raw: string) {
  if (!repository || !types.has(type) || Buffer.byteLength(raw) <= inlineHistoryBytes || header(raw)) return { data: raw };
  const value = parse(raw);
  const keys = type === 'candidate' ? ['id', 'candidate_id', 'revision']
    : type === 'tool_observation' ? ['name', 'call_id', 'observation_error', 'candidate_id', 'revision']
    : type === 'acceptance_evidence' ? ['name', 'evaluation_id', 'candidate_id', 'revision']
    : type === 'role_run_event' ? ['candidate_id', 'revision', 'type', 'event_harness_event', 'event_name', 'event_call_id', 'event_status', 'event_is_error', 'event_has_text', 'event_text_preview', 'event_text_hash']
    : ['candidate_id', 'revision'];
  const fields = Object.fromEntries(keys.map(key => [key, key.startsWith('event_') ? roleEventField(value, key) : field(value, key)]).filter(([, item]) => item !== null));
  const characters = raw.length - (raw.match(/[\uDC00-\uDFFF]/g)?.length ?? 0);
  const refs = type === 'candidate' && characters <= 65536 ? taskCandidateBlobs(value) : null;
  const size: HistorySize = { characters };
  if (characters !== raw.length) size.utf16 = raw.length;
  // The trace list used this estimate to skip loading large nested file lists. Keep it after wrapping the row.
  if (refs?.hashes.length) size.candidateRefSize = raw.length + refs.bytes;
  // Evidence digests bind to the exact serialized row text, including key order and whitespace.
  const hash = (await store.trajectories.putBlob(raw, repository)).$blob;
  return { data: JSON.stringify({ $historyBody: hash, ...size, fields }), hash };
}
