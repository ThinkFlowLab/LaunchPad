import { configuredRedactor } from '../core/redaction.js';
import type { Row, Store } from './database.js';
import { payloadHeader, TrajectoryError, type TrajectoryScope } from './trajectories.js';
import { currentRunTrace, traceSnapshot } from '../tasks/trace.js';
import { randomId } from '../core/security.js';
import { resolvedTaskCandidate, taskCandidateBlobs } from './task-payload-blobs.js';
import { historyBody, modelTextIdentity } from './history-bodies.js';

export {
  blobValue,
  candidateBlobKeys,
  candidateWithBodies,
  inputBlobBytes,
  inputBlobHashes,
  inputBlobKeys,
  inputBlobObjectKeys,
  isBlobRef,
  readDevelopmentCandidate,
  resolvedTaskCandidate,
  storedInput,
  storedTaskCandidate,
  taskCandidateBlobs,
  taskInput,
} from './task-payload-blobs.js';

// Readers of payloads that moved to trajectory files. A row written since #436 keeps a small header in its old column
// and a ref to its record; a row not migrated yet still holds the whole payload in the old column. Every reader that
// needs the whole payload goes through these, so migrated and not yet migrated rows read the same.

export type OperationTable = 'task_tools' | 'role_conversation_operations' | 'service_role_operations';
const sealed = (table: OperationTable) => table !== 'task_tools';

/** The whole request of a recorded runner call, as the JSON text it was recorded with. */
export async function operationRequestText(store: Store, table: OperationTable, row: Row): Promise<string> {
  if (row.request_ref) return JSON.stringify((await store.trajectories.read(row.request_ref)).data);
  return sealed(table) ? JSON.stringify(store.secrets.open(row.request, 'conversation-operation:' + row.id + ':request')) : String(row.request);
}

/** The whole result of a completed runner call, or null while it has none. */
export async function operationResult(store: Store, table: OperationTable, row: Row): Promise<any> {
  if (row.result_ref) return (await store.trajectories.read(row.result_ref)).data;
  if (row.result === null || row.result === undefined) return null;
  return sealed(table) ? store.secrets.open(row.result, 'conversation-operation:' + row.id + ':result') : JSON.parse(row.result);
}

/** A log record's data: the parsed JSON object when it serializes back to the same text, otherwise {$text}. */
export function logData(content: string): unknown {
  try { const value = JSON.parse(content); if (value && typeof value === 'object' && !Array.isArray(value) && !('$text' in value) && JSON.stringify(value) === content) return value; } catch {}
  return { $text: content };
}

/** The whole content of a task log, the same text it was inserted with. */
export async function logContent(store: Store, row: Row): Promise<string> {
  if (!row.content_ref) return String(row.content);
  const data = (await store.trajectories.read(row.content_ref)).data;
  return data && typeof data.$text === 'string' && Object.keys(data).length === 1 ? data.$text : JSON.stringify(data);
}

/** The trace snapshot of a model request or response, as stored before #436 (traceSnapshot JSON), or null. */
export async function modelSnapshot(store: Store, row: Row, part: 'request' | 'response'): Promise<string | null> {
  const ref = row[part + '_ref'];
  if (!ref) return legacySnapshot(store, row, part);
  // A snapshot moved from its column by the background migration is kept as it was stored.
  const data = (await store.trajectories.read(ref)).data;
  if (data && typeof data === 'object' && '$snapshot' in data) return JSON.stringify(data.$snapshot);
  return traceSnapshot(part === 'request' ? await store.trajectories.readModelRequest(ref) : data);
}

/** A snapshot still in its column: a conversation's was sealed as {snapshot}, any other is the snapshot JSON itself. */
export function legacySnapshot(store: Store, row: Row, part: 'request' | 'response'): string | null {
  const value = row[part + '_snapshot'];
  if (value === null || value === undefined || String(value).startsWith('{')) return value ?? null;
  return String((store.secrets.open(String(value), 'conversation-model-' + part + ':' + row.id) as { snapshot: string }).snapshot);
}

/** A reader's answer for a record whose file is missing or fails verification. */
export function unreadable(error: unknown) {
  if (error instanceof TrajectoryError) return { complete: false, missing_reason: error.code, detail: error.detail };
  throw error;
}

// An operation's task_history row (one per state change of a task_tools row) used to repeat the call's request and
// result, or since #436 their headers and refs. Since #1459 it only names the call, its state then and whether it had
// a result then: {"$operation":<task_tools id>,"state":…,"result":true|false}. The request and result are read from
// the task_tools row, so they are stored once.

/** The call an operation history row names, or null for a row that holds its own snapshot. */
export function operationHistoryCall(stored: unknown): { id: string; state: unknown; result: boolean } | null {
  const value = stored as { $operation?: unknown; state?: unknown; result?: unknown } | null;
  return value && typeof value === 'object' && typeof value.$operation === 'string' ? { id: value.$operation, state: value.state, result: value.result === true } : null;
}

const refBytes = (ref: unknown) => typeof ref === 'string' ? Number(ref.split(':')[2] ?? 0) : 0;

/**
 * The snapshot an operation history row stands for, as the trigger used to write it: the task_tools row's request, and
 * its result if the call had one at that state. A call recorded with trajectory refs reads like a #436 row did; one
 * recorded inline is masked with the registered credentials, as the trigger masked its copy.
 */
async function operationSnapshot(store: Store, call: { id: string; state: unknown; result: boolean }): Promise<string> {
  const [row] = await store.pg.sql`SELECT id, request, result, request_ref, result_ref FROM task_tools WHERE id = ${call.id}`;
  if (!row) throw new TrajectoryError('trajectory_missing', 'task_tools:' + call.id);
  if (typeof row.request_ref === 'string') {
    const result = call.result && typeof row.result_ref === 'string' ? JSON.stringify((await store.trajectories.read(row.result_ref)).data) : null;
    return traceSnapshot({ operation_id: call.id, state: call.state, request: JSON.stringify((await store.trajectories.read(row.request_ref)).data), result });
  }
  const value = { operation_id: call.id, state: call.state, request: row.request ?? null, result: call.result ? row.result ?? null : null };
  return traceSnapshot(configuredRedactor(store).clean(value));
}

/**
 * A task_history row's data. The snapshot an operation or a large log left there since #436 holds small fields and
 * refs; it is rebuilt from the trajectory file exactly as the full snapshot was stored before. An operation row since
 * #1459 is rebuilt from its task_tools row.
 */
export async function historyData(store: Store, row: Row): Promise<string> {
  const raw = typeof row.data === 'string' ? historyBody(store, row.data) : row.data;
  // A submitted candidate keeps its file lists as blobs (#1403); it is read back whole, exactly as it was stored before.
  if (row.type === 'candidate') {
    let stored: any; try { stored = JSON.parse(raw); } catch { return raw; }
    const resolved = resolvedTaskCandidate(store, stored);
    return resolved === stored ? raw : JSON.stringify(resolved);
  }
  if (row.type !== 'operation' && row.type !== 'runtime_log') return raw;
  const stored = JSON.parse(raw), data = stored?.data;
  const call = row.type === 'operation' ? operationHistoryCall(stored) : null;
  if (call) return await operationSnapshot(store, call);
  // A snapshot the background migration moved to a file as it was.
  if (typeof stored?.$trajectory === 'string') return JSON.stringify((await store.trajectories.read(stored.$trajectory)).data);
  if (row.type === 'operation' && typeof data?.request_ref === 'string') {
    const request = JSON.stringify((await store.trajectories.read(data.request_ref)).data);
    const result = typeof data.result_ref === 'string' ? JSON.stringify((await store.trajectories.read(data.result_ref)).data) : null;
    return traceSnapshot({ operation_id: data.operation_id, state: data.state, request, result });
  }
  if (row.type === 'runtime_log' && typeof data?.content_ref === 'string') return traceSnapshot(JSON.parse(await logContent(store, { content_ref: data.content_ref })));
  return raw;
}

/**
 * The size of the body a history snapshot refers to (characters when recorded, else record bytes), or null for one that
 * holds its own data. An operation row since #1459 counts its task_tools row's request and result.
 */
export async function historyRefBytes(store: Store, row: Row): Promise<number | null> {
  if (row.type === 'candidate') {
    let stored: any; try { stored = JSON.parse(row.data); } catch { return null; }
    const refs = taskCandidateBlobs(stored);
    return refs.hashes.length ? String(row.data).length + refs.bytes : null;
  }
  if (row.type !== 'operation' && row.type !== 'runtime_log') return null;
  let stored: any; try { stored = JSON.parse(row.data); } catch { return null; }
  const call = row.type === 'operation' ? operationHistoryCall(stored) : null;
  if (call) {
    const [tool] = await store.pg.sql`SELECT length(request) AS request_chars, length(result) AS result_chars, request_ref, result_ref FROM task_tools WHERE id = ${call.id}`;
    if (!tool) return 0;
    const request = typeof tool.request_ref === 'string' ? refBytes(tool.request_ref) : Number(tool.request_chars ?? 0);
    const result = !call.result ? 0 : typeof tool.result_ref === 'string' ? refBytes(tool.result_ref) : Number(tool.result_chars ?? 0);
    return request + result;
  }
  if (typeof stored?.$trajectory === 'string' && Number.isSafeInteger(stored.characters)) return stored.characters;
  const data = stored?.data, refs = [stored?.$trajectory, data?.request_ref, data?.result_ref, data?.content_ref].filter((ref): ref is string => typeof ref === 'string');
  return refs.length ? refs.reduce((sum, ref) => sum + refBytes(ref), 0) : null;
}

/** Logs larger than this go to the run's trajectory file; the row keeps their small fields. */
export const inlineLogBytes = 2048;

// A run's context and configuration snapshots (#1403). One larger than inlineSnapshotBytes is a record of a trajectory
// file; its task_runs column keeps the snapshot's header fields and the record's ref in $trajectory. Smaller ones, and
// those written before #1403 that the background migration has not reached yet, stay whole in the column.
export const inlineSnapshotBytes = 2048;
const snapshotHeaderKeys = ['schema_version', 'sha256', 'original_bytes', 'content_bytes', 'complete', 'missing_reason'];
export interface RunSnapshotHeader { $trajectory: string; sha256?: string; original_bytes?: number }

/** The header a moved snapshot left in its column, or null for a column that holds its snapshot. */
export function runSnapshotHeader(stored: unknown): RunSnapshotHeader | null {
  // A snapshot written whole starts with its own fields ({"schema_version":…); checking the prefix avoids parsing one.
  if (typeof stored !== 'string' || !stored.startsWith('{"$trajectory":')) return null;
  try { const header = JSON.parse(stored); return typeof header?.$trajectory === 'string' ? header : null; } catch { return null; }
}

/** A task_runs snapshot column's snapshot, the same text traceSnapshot produced when the run started. */
export async function runSnapshot(store: Store, stored: string): Promise<string> {
  const header = runSnapshotHeader(stored);
  return header ? JSON.stringify((await store.trajectories.read(header.$trajectory)).data) : stored;
}

/**
 * The text a task_runs snapshot column is stored as. text is a snapshot as traceSnapshot wrote it (JSON that serializes
 * back to the same text). A large one is appended to scope's file as an event record, unless `same` — the column of an
 * earlier run of the task — refers to a record of an identical snapshot (same sha256 and size) that has not expired:
 * a run started on unchanged context then shares that record instead of writing it again.
 */
export async function storedRunSnapshot(store: Store, scope: TrajectoryScope | null, id: string, text: string, same?: unknown): Promise<string> {
  if (!scope || Buffer.byteLength(text) <= inlineSnapshotBytes) return text;
  const snapshot = JSON.parse(text), earlier = runSnapshotHeader(same);
  let reuse = !!earlier && typeof snapshot?.sha256 === 'string' && earlier.sha256 === snapshot.sha256 && earlier.original_bytes === snapshot.original_bytes;
  try { reuse &&= await store.trajectories.live(earlier!.$trajectory); } catch { reuse = false; }
  // The column is written after the record's file is indexed.
  const ref = reuse ? earlier!.$trajectory : store.trajectories.append(scope, 'event', id, snapshot);
  if (!reuse) await store.trajectories.indexed(ref);
  const header: Record<string, unknown> = { $trajectory: ref };
  if (snapshot && typeof snapshot === 'object') for (const key of snapshotHeaderKeys) if (key in snapshot) header[key] = snapshot[key];
  return JSON.stringify(header);
}

/**
 * Inserts a task log. A large log of a task inside a run goes to the run's trajectory file: the row keeps its small
 * fields (type, phase, code, a clipped detail…) for queries and a ref for the whole text. Callers mask registered credentials before serializing the log.
 */
export async function insertTaskLog(store: Store, task: Row, content: string, createdAt = new Date().toISOString(), id = randomId()): Promise<string> {
  content = configuredRedactor(store).text(content);
  const { runId, role } = currentRunTrace(task);
  const scopedTask = runId && runId !== task.trace_run_id ? { ...task, trace_run_id: runId } : task;
  const scope = Buffer.byteLength(content) > inlineLogBytes ? store.trajectories.scopeOf(scopedTask) : null, data = scope ? logData(content) : null;
  const repository = task.repository_id ?? (await store.pg.sql`SELECT repository_id FROM tasks WHERE id = ${String(task.id)}`)[0]?.repository_id;
  const ref = scope && data && !('$text' in (data as object)) ? store.trajectories.append(scope, 'log', id, data) : null;
  if (ref) await store.trajectories.indexed(ref);
  let header: Record<string, unknown> | null = null;
  if (ref) {
    header = payloadHeader(data, ['detail']) as Record<string, unknown>;
    const model = data && typeof data === 'object' && (data as any).type === 'model' ? data as any : null;
    if (model && typeof model.content === 'string' && model.content) header.model_text_hash = modelTextIdentity(model.content);
  }
  await store.pg.sql`INSERT INTO task_logs (id, task_id, repository_id, content, created_at, content_ref, run_id, role)
    VALUES (${id}, ${String(task.id)}, ${String(repository)}, ${header ? JSON.stringify(header) : content}, ${createdAt}, ${ref}, ${runId}, ${role})`;
  return id;
}
