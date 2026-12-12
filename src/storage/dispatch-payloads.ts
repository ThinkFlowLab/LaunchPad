import { readDispatchEvent } from '../dispatch/repo.js';
import { oldSql } from '../db/old-sql.js';
import type { CreateOption, EventInput } from '../dispatch/store.js';
import type { Row, Store } from './database.js';
import { deliveryBody, transientBodyError } from './webhook-bodies.js';
import { TrajectoryError } from './trajectories.js';

type Merge = NonNullable<EventInput['merge']>;
type ObjectValue = Record<string, any>;
type DeliveryRef = {
  $dispatchDelivery: string;
  keys?: string[];
  aliases?: Record<string, string>;
  extra?: string;
};
type BlobRef = { $dispatchBlob: string };
type DispatchUpdate = { $dispatchMerge: string; at?: string };
const json = (value: unknown) => JSON.stringify(value);
const object = (value: unknown): value is ObjectValue => !!value && typeof value === 'object' && !Array.isArray(value);
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const optionKeys = ['input', 'requests'];
const mergeKeys = ['data', 'trigger'];
const updateScope = 'dispatch-merge-reference';
const updateRefs = new WeakMap<object, DispatchUpdate>();

async function deliveryPayload(store: Store, repositoryId: string, id: string): Promise<ObjectValue> {
  const row = await oldSql(store.pg).get(`SELECT payload,payload_ref,payload_sha256,payload_removed_at,dispatch_payload_sha256
    FROM deliveries WHERE id=? AND repository_id=? AND status='accepted'`, id, repositoryId);
  if (!row || (row.payload_removed_at && !row.dispatch_payload_sha256)) throw new Error('dispatch_delivery_unavailable');
  const value = row.dispatch_payload_sha256
    ? store.trajectories.getBlob(String(row.dispatch_payload_sha256))
    : JSON.parse(deliveryBody(store, row as Row).toString('utf8'));
  if (!object(value)) throw new Error('dispatch_delivery_invalid');
  return value;
}
const deliveryRef = (value: unknown): value is DeliveryRef => object(value) && typeof value.$dispatchDelivery === 'string';
const blobRef = (value: unknown): value is BlobRef => object(value) && Object.keys(value).length === 1 && hash(value.$dispatchBlob);
const deliveryKey = (ref: DeliveryRef, key: string): string => ref.aliases && Object.hasOwn(ref.aliases, key) ? ref.aliases[key]! : key;

/**
 * One viewer of the two dispatch documents. Small metadata can be read without loading a payload; the whole documents
 * (`options()`, `merge()`) need `load()` first, which reads the event's delivery once if they refer to it.
 */
export function dispatchPayloads(store: Store, event: Row) {
  const repositoryId = String(event.repository_id);
  let delivery: ObjectValue | undefined, failure: unknown, loaded = false;
  const unpack = (value: any): any => {
    if (blobRef(value)) return store.trajectories.getBlob(value.$dispatchBlob);
    if (!deliveryRef(value)) throw new Error('dispatch_payload_ref_invalid');
    if (value.$dispatchDelivery !== event.delivery_id) throw new Error('dispatch_delivery_mismatch');
    if (!loaded) throw new Error('dispatch_payloads_not_loaded');
    // A delivery that could not be read fails here, where the payload is needed, as it did when read on demand.
    if (!delivery) throw failure;
    if (!value.keys) return structuredClone(delivery);
    const body = delivery, extra = value.extra ? store.trajectories.getBlob(value.extra) as ObjectValue : {};
    return Object.fromEntries(value.keys.map(key => [key, Object.hasOwn(extra, key) ? extra[key] : structuredClone(body[deliveryKey(value, key)])]));
  };
  const readOptions = () => JSON.parse(String(event.options || '[]')) as CreateOption[];
  const readMerge = () => event.merge ? JSON.parse(String(event.merge)) as Merge : null;
  const restore = (value: ObjectValue, keys: string[]) => {
    const restored = { ...value };
    for (const key of keys) if (Object.hasOwn(restored, key + '_ref')) {
      restored[key] = unpack(restored[key + '_ref']);
      delete restored[key + '_ref'];
    }
    return restored;
  };
  let values: CreateOption[] | undefined;
  const refersToDelivery = () => !!event.delivery_id && [event.options, event.merge].some(text => String(text ?? '').includes('"$dispatchDelivery":'));
  return {
    /** Reads the delivery the documents refer to, if any; a failure is kept for the first payload that needs it. */
    async load(): Promise<void> {
      if (loaded || !refersToDelivery()) { loaded = true; return; }
      try { delivery = await deliveryPayload(store, repositoryId, String(event.delivery_id)); }
      catch (error) { failure = error; }
      loaded = true;
    },
    options: (metadataOnly = false) => metadataOnly ? readOptions() : values ??= readOptions().map(option => {
      return object(option?.spec) ? { ...option, spec: restore(option.spec, optionKeys) } as CreateOption : option;
    }),
    merge: (metadataOnly = false): Merge | null => {
      const merged = readMerge();
      return !merged || metadataOnly ? merged : restore(merged, mergeKeys) as Merge;
    },
  };
}

export function hasInlineDispatchPayload(options: CreateOption[], merge: Merge | null): boolean {
  return options.some(option => object(option?.spec) && optionKeys.some(key => (option.spec as ObjectValue)[key] != null))
    || !!merge && mergeKeys.some(key => (merge as ObjectValue)[key] != null);
}

/** A matching delivery field needs only its key. Values added or enriched by dispatch are content-addressed. */
export async function storeDispatchPayloads(
  store: Store, repositoryId: string, deliveryId: string | null, options: CreateOption[], merge: Merge | null,
  archivedBody?: ObjectValue,
) {
  if (!hasInlineDispatchPayload(options, merge)) return { options: json(options), merge: merge ? json(merge) : null, blobs: [] };
  let body = archivedBody;
  if (!body && deliveryId) {
    try { body = await deliveryPayload(store, repositoryId, deliveryId); }
    catch (error) {
      // A legacy option can outlive its delivery. It still carries the value to store safely as a blob.
      if (transientBodyError(error)) throw error;
    }
  }
  const blobs = new Set<string>();
  const stored = new Map<string, string>();
  const put = async (value: unknown, text = json(value)) => {
    let ref = stored.get(text);
    if (!ref) {
      ref = (await store.trajectories.putBlob(value, repositoryId)).$blob;
      stored.set(text, ref);
      blobs.add(ref);
    }
    return ref;
  };
  const whole = body && json(body);
  const pack = async (value: any, matchObject = false): Promise<DeliveryRef | BlobRef> => {
    const serialized = json(value);
    if (body && deliveryId && object(value)) {
      if (serialized === whole) return { $dispatchDelivery: deliveryId };
      const extra = [], aliases = [];
      const keys = Object.keys(value), rawObject = body.issue ? 'issue' : 'pull_request';
      for (const key of keys) {
        const source = matchObject && key === 'object' ? rawObject : key;
        if (!Object.hasOwn(body, source) || json(value[key]) !== json(body[source])) extra.push([key, value[key]]);
        else if (key !== source) aliases.push([key, source]);
      }
      if (extra.length < keys.length) return {
        $dispatchDelivery: deliveryId, keys,
        ...(aliases.length ? { aliases: Object.fromEntries(aliases) } : {}),
        ...(extra.length ? { extra: await put(Object.fromEntries(extra)) } : {}),
      };
    }
    return { $dispatchBlob: await put(value, serialized) };
  };
  const externalize = async (value: ObjectValue, keys: string[]) => {
    const stored = { ...value };
    for (const key of keys) if (stored[key] != null) {
      stored[key + '_ref'] = await pack(stored[key], key === 'data');
      delete stored[key];
    }
    return stored;
  };
  const storedOptions = [];
  for (const option of options) {
    storedOptions.push(object(option?.spec) ? { ...option, spec: await externalize(option.spec, optionKeys) } : option);
  }
  const storedMerge = merge ? await externalize(merge, mergeKeys) : null;
  return { options: json(storedOptions), merge: storedMerge ? json(storedMerge) : null, blobs: [...blobs] };
}

/** Explicit webhook expiry retains only the archival fields still used by dispatch. */
export async function retainDispatchDelivery(store: Store, row: Row): Promise<string | null> {
  if (!row.repository_id) return null;
  const marker = '"$dispatchDelivery":';
  const events = await store.pg.sql`SELECT options,merge FROM dispatch_events WHERE delivery_id=${String(row.id)} AND repository_id=${String(row.repository_id)}
    AND (strpos(options,${marker})>0 OR strpos(merge,${marker})>0)`;
  let whole = false;
  const keys = new Set<string>();
  for (const event of events) {
    const payloads = dispatchPayloads(store, event);
    const merge = payloads.merge(true) as ObjectValue | null;
    const refs = [...payloads.options(true).flatMap(option => optionKeys.map(key => (option?.spec as ObjectValue | undefined)?.[key + '_ref'])),
      ...mergeKeys.map(key => merge?.[key + '_ref'])];
    for (const ref of refs) {
      if (!deliveryRef(ref) || ref.$dispatchDelivery !== row.id) continue;
      if (!ref.keys) { whole = true; break; }
      const extra = ref.extra ? store.trajectories.getBlob(ref.extra) as ObjectValue : {};
      for (const key of ref.keys) if (!Object.hasOwn(extra, key)) keys.add(deliveryKey(ref, key));
    }
    if (whole) break;
  }
  if (!whole && !keys.size) return null;
  const repositoryId = String(row.repository_id), body = await deliveryPayload(store, repositoryId, String(row.id));
  return (await store.trajectories.putBlob(whole ? body : Object.fromEntries(Object.entries(body).filter(([key]) => keys.has(key))), repositoryId)).$blob;
}

export function dispatchUpdateRef(store: Store, eventId: string): DispatchUpdate {
  // Task input can also carry user values. Only references issued by the control plane may load another row.
  return { $dispatchMerge: store.secrets.seal({ eventId }, updateScope) };
}

function dispatchUpdateEventId(store: Store, value: any): string | undefined {
  if (!object(value) || typeof value.$dispatchMerge !== 'string' || Object.keys(value).some(key => key !== '$dispatchMerge' && key !== 'at')) return;
  let eventId: unknown;
  try { ({ eventId } = store.secrets.open(value.$dispatchMerge, updateScope)); }
  catch { return; }
  if (typeof eventId === 'string') return eventId;
}

/**
 * A wake event of a task's input (`wake_event`, an item of `wake_events`) with the dispatch merge it refers to read
 * back; any other value as it is. `taskInput` keeps the references, so the input can be read synchronously; the readers
 * that show the events (the request prompt, the memory contract, the run snapshot) resolve them with this.
 */
export async function resolvedDispatchUpdate(store: Store, value: any): Promise<any> {
  const eventId = dispatchUpdateEventId(store, value);
  return eventId ? resolveDispatchUpdate(store, value, await readDispatchEvent(store, eventId)) : value;
}
/** `input` with its wake events resolved (resolvedDispatchUpdate); the same object when it has none. */
export async function resolvedWakeEvents<T extends Record<string, any>>(store: Store, input: T): Promise<T> {
  if (!input || typeof input !== 'object' || (input.wake_event === undefined && !Array.isArray(input.wake_events))) return input;
  const out: Record<string, any> = { ...input };
  if (Array.isArray(input.wake_events)) out.wake_events = await Promise.all(input.wake_events.map(value => resolvedDispatchUpdate(store, value)));
  if (input.wake_event !== undefined) out.wake_event = await resolvedDispatchUpdate(store, input.wake_event);
  return out as T;
}

async function resolveDispatchUpdate(store: Store, value: any, event: Row | undefined) {
  const payloads = event && dispatchPayloads(store, event);
  await payloads?.load();
  return mergedUpdate(value, payloads?.merge());
}
function mergedUpdate(value: any, merge: Merge | null | undefined) {
  if (!merge) throw new Error('dispatch_merge_unavailable');
  const data = { ...merge.data, ...(Object.hasOwn(value, 'at') ? { at: value.at } : {}) };
  updateRefs.set(data, value as DispatchUpdate);
  return data;
}

export const storedDispatchUpdate = (value: any): any => object(value) ? updateRefs.get(value) ?? value : value;

export const inlineReviewUpdateBytes = 2048;
const reviewUpdateHash = (value: unknown) => object(value) && Object.keys(value).length === 1 && hash(value.$reviewBody) ? String(value.$reviewBody) : null;

/** A review update may be either an older inline row, a dispatch merge reference or a standalone body. */
function parseReviewUpdate(store: Store, text: unknown, invalid?: (raw: string) => unknown): any {
  let raw = String(text);
  const parse = () => {
    try { return JSON.parse(raw); } catch (error) { if (!invalid) throw error; return invalid(raw); }
  };
  let value = parse();
  const ref = reviewUpdateHash(value);
  if (ref) {
    const stored = store.trajectories.getBlob(ref);
    if (typeof stored !== 'string') throw new TrajectoryError('trajectory_corrupt', 'invalid review update body');
    raw = stored;
    value = parse();
  }
  return value;
}

export async function dispatchUpdateDataPg(store: Store, text: unknown, invalid?: (raw: string) => unknown): Promise<any> {
  const value = parseReviewUpdate(store, text, invalid);
  const eventId = dispatchUpdateEventId(store, value);
  return eventId ? resolveDispatchUpdate(store, value, await readDispatchEvent(store, eventId)) : value;
}

export async function storeReviewUpdate(store: Store, repository: string, raw: string) {
  if (!repository || Buffer.byteLength(raw) <= inlineReviewUpdateBytes) return { data: raw };
  // Existing compact references are below the threshold. Leave any older padded form alone too.
  let value: unknown;
  try { value = JSON.parse(raw); } catch { /* Preserve the raw text for legacy fallback readers. */ }
  if (reviewUpdateHash(value) || object(value) && typeof value.$dispatchMerge === 'string'
    && Object.keys(value).every(key => key === '$dispatchMerge' || key === 'at')) return { data: raw };
  const hash = (await store.trajectories.putBlob(raw, repository)).$blob;
  return { data: json({ $reviewBody: hash }), hash };
}

export async function insertReviewUpdate(store: Store, taskId: string, repository: string, eventKey: string, value: unknown): Promise<{ changes: number }> {
  return store.pg.transaction(async sql => {
    // The task lock precedes identity allocation and is shared with readers advancing its update cursor.
    const [task] = await sql`SELECT repository_id FROM tasks WHERE id=${taskId} FOR UPDATE`;
    if (!task || task.repository_id !== repository) return { changes: 0 };
    const { data } = await storeReviewUpdate(store, repository, json(value));
    const rows = await sql`INSERT INTO review_updates (task_id,event_key,data) VALUES (${taskId},${eventKey},${data})
      ON CONFLICT (event_key) DO NOTHING RETURNING id`;
    return { changes: rows.length };
  });
}

export async function readReviewUpdates(store: Store, taskId: string, through = 0) {
  return store.pg.sql<{ id: number; event_key: string; data: string }[]>`
    SELECT id,event_key,data FROM review_updates WHERE task_id=${taskId} AND id>${through} ORDER BY id`;
}
