import type { Row, Store } from './database.js';
import { storedDispatchUpdate } from './dispatch-payloads.js';

/** Task input keys whose large values (a pull request's changed files, the repository's file list) are stored as blobs. */
export const inputBlobKeys = ['files', 'snapshot_files', 'skipped_files'] as const;
/** Development candidate keys whose large file arrays are stored as content-addressed blobs outside SQLite (#1304). */
export const candidateBlobKeys = ['files', 'snapshot_files', 'skipped_files'] as const;
/** Values whose JSON is larger than this become blobs. */
export const inputBlobBytes = 2048;

const candidateBlobRefs = new WeakMap<object, Map<string, { value: unknown; ref: { $blob: string; bytes: number } }>>();

/** Task input keys whose large object values (the context files a task is given, by name) are stored as blobs (#1403). */
export const inputBlobObjectKeys = ['context_files'] as const;

/** A value that a stored row holds as a blob reference. */
export const isBlobRef = (value: unknown): value is { $blob: string; bytes: number } =>
  !!value && typeof value === 'object' && !Array.isArray(value) && typeof (value as { $blob?: unknown }).$blob === 'string';

// A task's input (tasks.input, #1403). Every top-level value larger than 2 KiB is stored as a content-addressed blob and
// the row keeps a reference in its place. Two kinds of values read back differently, as in a candidate: the file lists
// and context files (inputBlobKeys, inputBlobObjectKeys; up to megabytes) stay references when the input is read, and
// their readers call blobValue; every other value is read back by taskInput(), so readers see the input as written.
// storedInput() is the only producer of the text written to tasks.input. taskInput() resolves moved values for readers
// that need them (#1403 review, F2). Readers of inline fields or summaries can parse the row directly.
//
// SQL reads a few small fields inside values that may move (the board, workspace cleanup, related deliveries, the
// review readiness check), and so do the readers that have no store at hand. A reference keeps those fields next to
// itself, in the value's own shape: {"$blob": …, "bytes": …, "head": {"ref": …}}, so json_extract(input,'$.bot_pr.head.ref')
// reads the same before and after.
const pullRequestFields = [['number'], ['title'], ['state'], ['draft'], ['merged'], ['html_url'], ['head', 'ref'], ['head', 'sha']];
const inputSummaryPaths: Record<string, string[][]> = {
  target: [['type'], ['number'], ['ref']],
  object: pullRequestFields,
  bot_pr: pullRequestFields,
  pr: [['head', 'ref']],
  contract: [['endpoint'], ['source', 'type'], ['source', 'file_issues']],
  previous_result: [['finished_at']],
  previous_delivery: [['finished_at']],
  recovery: [['source_workspace_id']],
  integration: [['source_workspace_id'], ['state']],
  revision: [['source']],
};
const lazyInputKeys: readonly string[] = [...inputBlobKeys, ...inputBlobObjectKeys];

/** A reference storedInput wrote: {$blob: <sha256>, bytes, ...the fields SQL reads}. */
const inputRef = (value: unknown): value is { $blob: string; bytes: number } =>
  !!value && typeof value === 'object' && !Array.isArray(value) && /^[a-f0-9]{64}$/.test(String((value as any).$blob)) && typeof (value as any).bytes === 'number';

/** The small fields of a moved value that stay next to its reference, in the value's shape. */
function inputSummary(key: string, value: unknown): Record<string, unknown> {
  const out: Record<string, any> = {};
  for (const path of inputSummaryPaths[key] ?? []) {
    let at: any = value;
    for (const part of path) at = at && typeof at === 'object' ? at[part] : undefined;
    if (at === undefined || (at !== null && typeof at === 'object')) continue;
    let into = out;
    for (const part of path.slice(0, -1)) into = into[part] ??= {};
    into[path.at(-1)!] = at;
  }
  return out;
}

/**
 * The JSON text a task's input is stored as: every top-level value over 2 KiB replaced by a blob reference (with the
 * fields SQL reads). A value that already is a reference is kept as it is.
 */
export async function storedInput(store: Store, input: Record<string, any>, repositoryId: string): Promise<string> {
  let stored: Record<string, any> | null = null;
  for (const [key, original] of Object.entries(input ?? {})) {
    const value = key === 'wake_events' && Array.isArray(original) ? original.map(storedDispatchUpdate)
      : key === 'wake_event' ? storedDispatchUpdate(original) : original;
    if (value !== original) (stored ??= { ...input })[key] = value;
    if (value === undefined || inputRef(value) || JSON.stringify(value).length <= inputBlobBytes) continue;
    (stored ??= { ...input })[key] = { ...await store.trajectories.putBlob(value, repositoryId), ...inputSummary(key, value) };
  }
  return JSON.stringify(stored ?? input ?? {});
}

/**
 * A task's input as written: the stored text (or an already parsed input) with every moved value read back except the
 * file lists and context files, which stay references for blobValue. An empty or missing input is {}.
 */
export function taskInput(store: Store, text: unknown): Record<string, any> {
  const input = typeof text === 'string' ? (text ? JSON.parse(text) : {}) : (text ?? {});
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  let out: Record<string, any> | null = null;
  for (const [key, value] of Object.entries(input)) if (inputRef(value) && !lazyInputKeys.includes(key)) (out ??= { ...input })[key] = slotValue(store, value);
  // Wake events stay references to their dispatch events: the readers that show them resolve them (resolvedWakeEvents).
  return out ?? input;
}

/** The blobs a stored task input refers to, for the background migration to read back. */
export const inputBlobHashes = (text: string): string[] => Object.values(JSON.parse(text) ?? {}).filter(inputRef).map(ref => ref.$blob);

// A task_records candidate (#1403). Every value of it larger than 2 KiB is stored as a content-addressed blob, and the
// row keeps a reference ({$blob, bytes}) where the value was, so readers of ids, kinds, references, versions, shas and
// source_workspace_id read the row as before. Values are taken at fixed places ("slots"): each key of an artifact's
// content (the content itself when it is not an object), each evidence result, and each key of the claims (the claims
// themselves when not an object). The task_history copy of a submitted candidate is stored the same way and shares the
// blobs. The candidate id hashes the full candidate and does not change.
//
// Two kinds of slots read back differently. The file lists of code and files artifacts (files, snapshot_files,
// skipped_files; about 1 MB per candidate in production) stay references when the record is read: the few readers
// that need them call resolvedTaskCandidate. Every other value (a "body": a report's text, an evidence result, the
// claims) is read back with the record by candidateWithBodies, so readers see the candidate as it was submitted.
const fileArtifact = (artifact: any) => (artifact?.kind === 'code' || artifact?.kind === 'files') && artifact.content && typeof artifact.content === 'object' && !Array.isArray(artifact.content);
const plainObject = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const largeValue = (value: unknown) => value !== undefined && JSON.stringify(value).length > inputBlobBytes;

/** A reference this module wrote into a candidate slot: exactly {$blob: <sha256>, bytes}. */
const slotRef = (value: unknown): value is { $blob: string; bytes: number } =>
  plainObject(value) && /^[a-f0-9]{64}$/.test(String(value.$blob)) && typeof value.bytes === 'number' && Object.keys(value).length === 2;

/**
 * The candidate with each slot's value replaced by what `map` returns for it (files: whether the slot is a file list);
 * the same object when nothing changes. Keys keep their order, so a candidate read back serializes to the same text.
 */
function mapCandidateSlots<T>(candidate: T, map: (value: unknown, files: boolean) => unknown): T {
  if (!plainObject(candidate)) return candidate;
  let changed = false;
  const slot = (value: unknown, files: boolean) => { const next = map(value, files); if (next !== value) changed = true; return next; };
  const keys = (object: Record<string, any>, files: (key: string) => boolean) => {
    let out: Record<string, any> | null = null;
    for (const [key, value] of Object.entries(object)) { const next = slot(value, files(key)); if (next !== value) (out ??= { ...object })[key] = next; }
    return out ?? object;
  };
  const next: Record<string, any> = { ...candidate };
  if (Array.isArray(next.artifacts)) next.artifacts = next.artifacts.map((artifact: any) => {
    if (!plainObject(artifact) || artifact.content === undefined) return artifact;
    // A content kept whole as a blob is a reference, itself an object: it is one slot, not an object of slots.
    const content = plainObject(artifact.content) && !slotRef(artifact.content)
      ? keys(artifact.content, key => fileArtifact(artifact) && (candidateBlobKeys as readonly string[]).includes(key)) : slot(artifact.content, false);
    return content === artifact.content ? artifact : { ...artifact, content };
  });
  if (Array.isArray(next.evidence)) next.evidence = next.evidence.map((entry: any) => {
    if (!plainObject(entry) || entry.result === undefined) return entry;
    const result = slot(entry.result, false);
    return result === entry.result ? entry : { ...entry, result };
  });
  if (plainObject(next.claims) && !slotRef(next.claims)) next.claims = keys(next.claims, () => false);
  else if (next.claims !== undefined) next.claims = slot(next.claims, false);
  return changed ? next as T : candidate;
}

// A blob never changes once written (its name is its hash), and bodies are read with every record read: the values of
// the most recently read ones are kept per store, and each reader gets its own copy.
const bodyCache = new WeakMap<Store, Map<string, { value: unknown; bytes: number }>>();
const bodyCacheBytes = 16 * 1024 * 1024;
function slotValue(store: Store, ref: { $blob: string; bytes: number }): unknown {
  let cache = bodyCache.get(store);
  if (!cache) bodyCache.set(store, cache = new Map());
  const hit = cache.get(ref.$blob);
  if (hit) { cache.delete(ref.$blob); cache.set(ref.$blob, hit); return structuredClone(hit.value); }
  const value = store.trajectories.getBlob(ref.$blob);
  if (ref.bytes <= 256 * 1024) {
    cache.set(ref.$blob, { value, bytes: ref.bytes });
    let total = 0; for (const entry of cache.values()) total += entry.bytes;
    for (const [hash, entry] of cache) { if (total <= bodyCacheBytes) break; cache.delete(hash); total -= entry.bytes; }
    return structuredClone(value);
  }
  return value;
}

/** A candidate with every value over 2 KiB replaced by a blob reference; the same object when nothing is moved. */
export async function storedTaskCandidate<T>(store: Store, candidate: T, repositoryId: string): Promise<T> {
  const values = new Set<unknown>();
  mapCandidateSlots(candidate, value => {
    if (!slotRef(value) && largeValue(value)) values.add(value);
    return value;
  });
  if (!values.size) return candidate;
  const refs = new Map<unknown, { $blob: string; bytes: number }>();
  for (const value of values) refs.set(value, await store.trajectories.putBlob(value, repositoryId));
  return mapCandidateSlots(candidate, value => refs.get(value) ?? value);
}

/** A stored candidate with its bodies read back and its file lists left as references: what a task record holds. */
export function candidateWithBodies<T>(store: Store, candidate: T): T {
  return mapCandidateSlots(candidate, (value, files) => !files && slotRef(value) ? slotValue(store, value) : value);
}

/** A stored candidate with every value it keeps as a blob read back, so it reads (and hashes) like the original. */
export function resolvedTaskCandidate<T>(store: Store, candidate: T): T {
  return mapCandidateSlots(candidate, value => slotRef(value) ? slotValue(store, value) : value);
}

/** The blobs a stored candidate refers to, and their total size. */
export function taskCandidateBlobs(candidate: any): { hashes: string[]; bytes: number } {
  const refs: { $blob: string; bytes: number }[] = [];
  mapCandidateSlots(candidate, value => { if (slotRef(value)) refs.push(value); return value; });
  return { hashes: refs.map(ref => ref.$blob), bytes: refs.reduce((sum, ref) => sum + Number(ref.bytes || 0), 0) };
}

/** A task input value that may be a blob reference. */
export function blobValue<T = any>(store: Store, value: T | { $blob: string }): T {
  return value && typeof value === 'object' && typeof (value as { $blob?: unknown }).$blob === 'string' ? store.trajectories.getBlob((value as { $blob: string }).$blob) as T : value as T;
}

/**
 * The JSON text a development_candidates row is stored as: large file/snapshot lists become content-addressed blobs so
 * hot metadata reads (`base_sha`, `tree_sha`, `branch`, `published`, `remote_sha`) never parse multi-megabyte SQLite rows.
 */
export async function storedCandidate(store: Store, candidate: Record<string, any>, repositoryId: string): Promise<string> {
  const stored = { ...candidate };
  const cached = candidateBlobRefs.get(candidate);
  for (const key of candidateBlobKeys) {
    const value = stored[key];
    if (!Array.isArray(value)) continue;
    const hit = cached?.get(key);
    if (hit && hit.value === value && await store.trajectories.blobIndexed(repositoryId, hit.ref.$blob)) { stored[key] = hit.ref; continue; }
    if (JSON.stringify(value).length > inputBlobBytes) {
      const ref = await store.trajectories.putBlob(value, repositoryId);
      stored[key] = ref;
      let map = candidateBlobRefs.get(candidate);
      if (!map) { map = new Map(); candidateBlobRefs.set(candidate, map); }
      map.set(key, { value, ref });
    }
  }
  return JSON.stringify(stored);
}

/** Persists a development candidate with its large file arrays externalized to the blob store. */
export async function saveDevelopmentCandidate(
  store: Store, taskId: string, candidate: Record<string, any>, repositoryId?: string, expected?: Row,
): Promise<void> {
  await store.pg.transaction(async sql => {
    const [task] = await sql`SELECT repository_id,attempt,claim_token FROM tasks WHERE id=${taskId} FOR UPDATE`;
    if (!task || (repositoryId && task.repository_id !== repositoryId)) throw new Error('development_candidate_task_missing');
    if (expected && (task.attempt !== expected.attempt || task.claim_token !== (expected.claim_token ?? null))) {
      throw new Error('development_candidate_claim_changed');
    }
    const [record] = await sql`SELECT revision FROM task_records WHERE task_id=${taskId}`;
    const text = await storedCandidate(store, candidate, task.repository_id);
    await sql`INSERT INTO development_candidates (task_id,data,branch,remote_sha,source_workspace_id,task_revision,task_attempt)
      VALUES (${taskId},${text},${candidate.branch ?? null},${candidate.branch_confirmed?.sha ?? null},
        ${candidate.source_workspace_id ?? null},${record?.revision ?? null},${task.attempt})
      ON CONFLICT (task_id) DO UPDATE SET data=excluded.data,branch=excluded.branch,remote_sha=excluded.remote_sha,
        source_workspace_id=excluded.source_workspace_id,task_revision=excluded.task_revision,task_attempt=excluded.task_attempt`;
  });
}

/** Deletes a publication candidate within the task's state transition. */
export async function deleteDevelopmentCandidate(store: Store, taskId: string): Promise<void> {
  await store.pg.sql`DELETE FROM development_candidates WHERE task_id=${taskId}`;
}

/**
 * Reads a development candidate: its lightweight metadata, or with `expand` its externalized blob arrays too (their refs
 * cached for fast metadata saves).
 */
export async function readDevelopmentCandidate(store: Store, taskId: string, expand = false): Promise<any> {
  const [row] = await store.pg.sql`SELECT data FROM development_candidates WHERE task_id=${taskId}`;
  return expand ? expandDevelopmentCandidate(store, row?.data) : candidateMetadata(row?.data);
}

function expandDevelopmentCandidate(store: Store, data?: string): any {
  if (!data) return null;
  const candidate = JSON.parse(data);
  if (!candidate || typeof candidate !== 'object') return candidate;
  const refs = new Map<string, { value: unknown; ref: { $blob: string; bytes: number } }>();
  for (const key of candidateBlobKeys) {
    const raw = candidate[key];
    if (raw && typeof raw === 'object' && typeof raw.$blob === 'string') {
      const resolved = blobValue(store, raw);
      candidate[key] = resolved;
      refs.set(key, { value: resolved, ref: raw });
    }
  }
  if (refs.size) candidateBlobRefs.set(candidate, refs);
  return candidate;
}

/**
 * The lightweight metadata of a development candidate without loading externalized blobs. Strips raw `{ $blob }`
 * placeholders from file-array keys so metadata-only callers can never treat a blob ref as an array.
 */
function candidateMetadata(data?: string): any {
  if (!data) return null;
  const candidate = JSON.parse(data);
  if (!candidate || typeof candidate !== 'object') return candidate;
  for (const key of candidateBlobKeys) {
    const raw = candidate[key];
    if (raw && typeof raw === 'object' && typeof raw.$blob === 'string') delete candidate[key];
  }
  return candidate;
}

/** Drops inline base64 file bodies from a confirmed-published candidate while keeping its path/sha/mode manifest. */
export async function stripPublishedCandidateBodies(store: Store, taskId: string, candidate: Record<string, any>, repositoryId?: string, expected?: Row): Promise<void> {
  if (!Array.isArray(candidate?.files) || !candidate.files.some((f: any) => typeof f?.base64 === 'string')) return;
  const slim = { ...candidate, files: candidate.files.map(({ base64: _b, ...rest }: any) => rest) };
  await saveDevelopmentCandidate(store, taskId, slim, repositoryId, expected);
}
