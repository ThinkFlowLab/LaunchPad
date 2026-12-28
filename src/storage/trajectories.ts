import { closeSync, existsSync, fdatasync, fdatasyncSync, close as closeAsync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, writeSync } from 'node:fs';
import { open as openAsync, opendir as opendirAsync, rm as rmAsync, stat as statAsync } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import type { Database } from '../db/database.js';
import { scrubProfileData } from '../identity/profile/isolation.js';
import { ToolResultFiles } from './tool-results.js';
import { addUsage, blobHeld, closeFile, conversationsWithFiles, deleteFilesOf, deleteMissingFiles, deleteProjectBlobs, deleteTurnFilesOf, deleteUsage, expireFiles, fileEntry, fileLive,
  fileLocation, insertBlob, insertFile, liveFilesAfter, lockBlob, markFileDeleted, openFiles, removeUnheldBlob, sealFile, type Closing, type FileCounts, type FileTotals, type NewFile,
  type UsageRow } from './repo/trajectories.js';

// Trajectories keep the bodies of agent work (model requests and responses, tool calls and results, large logs) in
// append-only JSONL files, one per run, instead of in database rows. PostgreSQL keeps one entry per file
// (trajectory_files, src/storage/repo/trajectories.ts), inserted when the file is opened and updated once when it is
// closed, and a locator ("ref") on the rows that already exist for records that are looked up one by one. Appending a
// line never touches the database.
//
// A line is {"seq","at","type","id","prev","data"}: prev is the sha256 of the previous line (without its newline), so
// the file is a hash chain. The close update anchors the chain (record count, byte size, last hash): a truncated or
// edited file is reported when it is read. A ref is "<file id>:<offset>:<length>:<sha256 of the line>", so a single
// record is verified without reading its neighbours.
//
// Write order: append the line first, then commit the database row that points to it, after the file's entry is written
// (`indexed`). A crash in between leaves a line nothing references, which is ignored; the database never points to bytes
// that were not written, nor to a file without an entry.

export const recordTypes = ['model_request', 'model_response', 'tool_call', 'tool_result', 'log', 'event'] as const;
export type RecordType = typeof recordTypes[number];

export const DEFAULT_TRAJECTORY_ORPHAN_SWEEP_MS = 60 * 60_000;
export const MIN_TRAJECTORY_ORPHAN_SWEEP_MS = 60_000;

/**
 * Resolves the periodic interval for `Trajectories.sweepOrphans()` from `BOT_TRAJECTORY_ORPHAN_SWEEP_MS`.
 * Defaults to 60 minutes; accepts `0` (disables orphan sweeping) or an integer >= 60000 ms.
 */
export function resolveTrajectoryOrphanSweepMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.BOT_TRAJECTORY_ORPHAN_SWEEP_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_TRAJECTORY_ORPHAN_SWEEP_MS;
  const trimmed = raw.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isSafeInteger(parsed) || (parsed > 0 && parsed < MIN_TRAJECTORY_ORPHAN_SWEEP_MS)) {
    throw new Error(`BOT_TRAJECTORY_ORPHAN_SWEEP_MS must be 0 or an integer >= ${MIN_TRAJECTORY_ORPHAN_SWEEP_MS}, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

/** Which file a record goes to. key identifies the open file in this process; path is relative, without ".jsonl". */
export interface TrajectoryScope {
  key: string; path: string; repository_id: string | null; task_id: string | null; run_id: string | null;
  conversation_id: string | null; turn_id: string | null;
}

export class TrajectoryError extends Error {
  /** cause: the file system error behind a file that could not be opened (ENOENT, or EMFILE while out of descriptors). */
  constructor(readonly code: 'trajectory_corrupt' | 'trajectory_truncated' | 'trajectory_missing' | 'trajectory_ref_invalid' | 'trajectory_expired', readonly detail: string, options?: { cause?: unknown }) {
    super(code + ': ' + detail, options);
  }
}

export interface TrajectoryLine { seq: number; at: string; type: RecordType; id: string; prev: string | null; data: any }
interface Handle {
  id: string; scope: TrajectoryScope; path: string; fd: number; seq: number; last: string | null; bytes: number; records: number;
  counts: Partial<Record<RecordType, [number, number]>>; used: number; closed: boolean; broken: boolean;
  // The file's entry, its insert, and whether that is known to have landed.
  entry: NewFile; indexing: Promise<void>; indexedOk: boolean;
  // Serializes fdatasync and the final close of the descriptor.
  chain: Promise<void>;
  // The last model request written to this file and its messages' hashes, for delta encoding.
  lastRequest?: { ref: string; hashes: string[]; depth: number };
}

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
/** An inline image, as a model request carries it: a base64 data URL. */
const inlineImageData = /^data:image\/[a-z0-9.+-]+;base64,/i;
/**
 * The same JSON with every inline image payload replaced by a placeholder (#56): the bytes of a picture a model was
 * shown stay in the sealed store they came from and never enter a trajectory. A value with no payload is returned as
 * it was, so a request without images is recorded byte for byte.
 */
export function withoutImagePayloads<T>(value: T): T {
  if (typeof value === 'string') return (inlineImageData.test(value) ? '[image]' : value) as T;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map(item => { const out = withoutImagePayloads(item); if (out !== item) changed = true; return out; });
    return (changed ? next : value) as T;
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) { const out = withoutImagePayloads(item); if (out !== item) changed = true; next[key] = out; }
    return (changed ? next : value) as T;
  }
  return value;
}
/** A path segment from an id: letters, digits, "_" and "-" only, never "." or "..". */
export const segment = (value: unknown) => String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120) || '_';
const refPattern = /^([a-f0-9]{16}):(\d+):(\d+):([a-f0-9]{64})$/;
/** The longest delta chain a model request may have before its file gets a full snapshot again. */
const maxRequestDepth = 64;

/** Parses a ref; throws trajectory_ref_invalid for anything else. */
export function parseRef(ref: string) {
  const match = refPattern.exec(ref);
  if (!match) throw new TrajectoryError('trajectory_ref_invalid', String(ref).slice(0, 120));
  return { file: match[1]!, offset: Number(match[2]), length: Number(match[3]), sha256: match[4]! };
}

/** Who writes the open files of this process (an engine instance, src/tasks/repo/claims.ts). */
export interface TrajectoryOwner {
  /** This process's instance id, recorded on the files it opens. */
  id(): string;
  /** The instances among `owners` that are gone; their open files are the sealer's to close. */
  orphaned(owners: string[]): Promise<string[]>;
}

/**
 * The totals per project and kind (kind 'files', 'records:<type>', 'blobs', 'expired') that the storage page shows. Every
 * change is added here in memory and written every ten seconds as one batch (design/postgresql W2 §4.6). A batch keeps
 * its id until it is written, and PostgreSQL applies an id once, so a batch retried after an answer that never came is
 * not added twice. A process that is killed between writes loses the changes since its last successful write.
 */
export class UsageBuffer {
  private pending = new Map<string, UsageRow>();
  // The batch being written or waiting to be written again, with its id.
  private unsent: { id: string; rows: UsageRow[] } | null = null;
  private writing: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  constructor(private readonly pg: Database) {
    this.timer = setInterval(() => { void this.flush().catch(() => {}); }, 10_000);
    this.timer.unref?.();
  }
  add(repository: string, kind: string, count: number, bytes: number): void {
    if (!count && !bytes) return;
    const key = repository + '\0' + kind, row = this.pending.get(key) ?? { repository_id: repository, kind, count: 0, bytes: 0 };
    row.count += count; row.bytes += bytes;
    this.pending.set(key, row);
  }
  /** Writes what was added so far; resolves once it is written (rejects when the write failed; it is tried again later). */
  flush(): Promise<void> {
    const run = this.writing.then(() => this.write());
    this.writing = run.catch(() => {});
    return run;
  }
  /** Drops the changes of a project that is being removed, after a batch being written lands. */
  async forget(repository: string): Promise<void> {
    await this.writing;
    for (const [key, row] of this.pending) if (row.repository_id === repository) this.pending.delete(key);
    if (this.unsent) this.unsent.rows = this.unsent.rows.filter(row => row.repository_id !== repository);
  }
  /** Stops the timer and writes what is left. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.flush().catch(error => console.error('[trajectories] usage totals not written:', error));
  }
  private async write(): Promise<void> {
    // Once an earlier batch is acknowledged, flush the newer changes in this interval too.
    try {
      if (this.unsent) {
        await addUsage(this.pg, this.unsent.id, this.unsent.rows);
        this.unsent = null;
      }
      const rows = [...this.pending.values()].filter(row => row.count || row.bytes);
      this.pending.clear();
      if (!rows.length) return;
      this.unsent = { id: randomBytes(12).toString('hex'), rows };
      await addUsage(this.pg, this.unsent.id, rows);
      this.unsent = null;
    } catch (error) {
      console.error('[trajectories] writing usage totals failed, retrying later:', (error as Error)?.message ?? error);
      throw error;
    }
  }
}

export class Trajectories {
  readonly root: string;
  readonly results: ToolResultFiles;
  /** Content-addressed blobs: <blobs>/sha256/<first two hex digits>/<sha256>. */
  readonly blobs: string;
  readonly usage: UsageBuffer;
  private readonly temporary: boolean;
  private readonly open = new Map<string, Handle>();
  private readonly handles = new Map<string, Handle>();
  // Index writes not answered yet (entries and closes); shutdown waits for them.
  private readonly writes = new Set<Promise<unknown>>();
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  private sweepStopped = false;
  private sweeping: Promise<number> | null = null;
  /** Set by the store: a post-commit cleanup failure is audited instead of escaping or disappearing. */
  onCleanupFailure?: (where: { repository_id?: string; conversation_id?: string }, error: unknown) => void;

  /** root: the directory that holds the files; null keeps them in a temporary directory (an in-memory database). */
  constructor(private readonly pg: Database, private readonly owner: TrajectoryOwner, root: string | null,
    readonly idleMs = 30 * 60_000, private readonly clean: (value: unknown) => unknown = value => value) {
    this.temporary = root === null;
    this.root = root === null ? mkdtempSync(join(tmpdir(), 'bot-trajectories-')) : resolve(root);
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.results = new ToolResultFiles(pg, root === null ? join(this.root, 'tool-results') : process.env.BOT_TOOL_RESULTS_DIR || join(dirname(this.root), 'tool-results'));
    this.blobs = root === null ? join(this.root, '.blobs') : join(dirname(this.root), 'blobs');
    this.usage = new UsageBuffer(pg);
    // A file nothing appended to for a while is closed; a later record opens a continuation file.
    this.timer = setInterval(() => {
      this.closeIdle();
      this.sweepResults();
    }, Math.min(idleMs, 60_000));
    this.timer.unref?.();
  }

  /** O(1) runtime count of open trajectory files, active handles, and pending index writes. */
  stats(): { openFiles: number; trackedHandles: number; pendingWrites: number } {
    return { openFiles: this.open.size, trackedHandles: this.handles.size, pendingWrites: this.writes.size };
  }

  /** The file a task's records belong to: a conversation turn, an explicit scope, or the task's current run. */
  scopeOf(task: Record<string, any>): TrajectoryScope | null {
    if (task.trajectory) return task.trajectory as TrajectoryScope;
    if (task.conversation_id) {
      const turn = String(task.id ?? 'turn');
      return { key: `turn:${task.conversation_id}:${turn}`, path: `conversations/${segment(task.conversation_id)}/${segment(turn)}`, repository_id: task.repository_id ?? null,
        task_id: null, run_id: null, conversation_id: String(task.conversation_id), turn_id: turn };
    }
    if (task.id && task.trace_run_id && task.repository_id) return runScope(String(task.repository_id), String(task.id), String(task.trace_run_id));
    return null;
  }

  /**
   * Appends one record and returns its ref. The line is in the page cache when this returns; sync() makes it durable.
   * A row that keeps the ref is written after `indexed(ref)`, so it never names a file without an entry.
   */
  append(scope: TrajectoryScope, type: RecordType, id: string, data: unknown): string {
    data = scrubProfileData(data);
    let handle = this.handle(scope);
    const line = JSON.stringify({ seq: handle.seq + 1, at: new Date().toISOString(), type, id: String(id), prev: handle.last, data: data ?? null });
    const bytes = Buffer.from(line + '\n');
    try { writeAll(handle.fd, bytes); }
    catch (error) {
      // A partly written line would break the chain for every later line: cut it off, or give up on this file.
      try { ftruncateSync(handle.fd, handle.bytes); } catch { handle.broken = true; this.finish(handle); }
      throw error;
    }
    const offset = handle.bytes, digest = sha256(line);
    handle.bytes += bytes.length; handle.seq++; handle.records++; handle.last = digest; handle.used = Date.now();
    const count = handle.counts[type] ?? [0, 0]; count[0]++; count[1] += bytes.length; handle.counts[type] = count;
    return `${handle.id}:${offset}:${bytes.length - 1}:${digest}`;
  }

  /**
   * Resolves once the entry of the file holding `ref` is in the database (it is written when the file opens, outside the
   * caller's transaction). Rejects when the entry cannot be written; a row must not keep the ref then.
   */
  async indexed(ref: string): Promise<void> {
    const handle = this.handles.get(parseRef(ref).file);
    if (!handle || handle.indexedOk) return;
    const first = handle.indexing;
    try { await first; }
    catch {
      if (handle.indexing === first) handle.indexing = this.track(insertFile(this.pg, handle.entry));
      await handle.indexing;
    }
    handle.indexedOk = true;
  }

  /** Waits until the file holding ref is on disk (fdatasync) and indexed; for records a retried call replays. */
  async sync(ref: string): Promise<void> {
    const handle = this.handles.get(parseRef(ref).file);
    // A closed file is synced before its descriptor closes.
    if (!handle) return;
    if (handle.closed) { await handle.chain; return this.indexed(ref); }
    const done = handle.chain.then(() => new Promise<void>((ok, fail) => fdatasync(handle.fd, error => error ? fail(error) : ok())));
    handle.chain = done.catch(() => {});
    await done;
    await this.indexed(ref);
  }

  /**
   * A model request, as the messages added since the previous request in the same file. The previous request's
   * messages must be a prefix of this one's; otherwise (compaction, another conversation) the line holds them all.
   * The caller has already removed the credentials registered for this run.
   */
  appendModelRequest(scope: TrajectoryScope, id: string, body: Record<string, any>): string {
    const recorded = withoutImagePayloads(body), handle = this.handle(scope), hasMessages = Array.isArray(recorded.messages), messages: any[] = hasMessages ? recorded.messages : [];
    const hashes = hasMessages ? messages.map(message => sha256(JSON.stringify(message))) : [], last = handle.lastRequest;
    const delta = hasMessages && !!last && last.depth < maxRequestDepth && last.hashes.length <= hashes.length && last.hashes.every((hash, i) => hash === hashes[i]);
    const data = delta ? { previous: last!.ref, from: last!.hashes.length, body: { ...recorded, messages: messages.slice(last!.hashes.length) } } : { body: recorded };
    const ref = this.append(scope, 'model_request', id, { ...data, body: this.clean(data.body) });
    // append() may have replaced a broken handle; the chain state belongs to the file the line went to.
    const target = this.handles.get(parseRef(ref).file);
    if (target) target.lastRequest = hasMessages ? { ref, hashes, depth: delta && target === handle ? last!.depth + 1 : 0 } : undefined;
    return ref;
  }

  /** A model response, redacted like its request: the model can repeat what a tool printed. */
  appendModelResponse(scope: TrajectoryScope, id: string, value: unknown): string {
    return this.append(scope, 'model_response', id, this.clean(withoutImagePayloads(value)));
  }

  /** The full body of a model request written by appendModelRequest. */
  async readModelRequest(ref: string): Promise<Record<string, any>> {
    const parts: { from: number; body: Record<string, any> }[] = [];
    let file: string | undefined, path: string | undefined;
    for (let current: string | undefined = ref, steps = 0; current; steps++) {
      if (steps > maxRequestDepth + 1) throw new TrajectoryError('trajectory_corrupt', 'model request chain too long');
      const locator = parseRef(current);
      if (locator.file !== file) {
        file = locator.file;
        path = await this.pathOf(file);
      }
      const line = this.readAt(path!, locator), data = line.data ?? {};
      if (line.type !== 'model_request' || !data.body) throw new TrajectoryError('trajectory_corrupt', 'not a model request: ' + current.slice(0, 40));
      parts.unshift({ from: Number(data.from ?? 0), body: data.body });
      current = data.previous;
    }
    if (parts.length === 1 && !Array.isArray(parts[0]!.body.messages)) return { ...parts[0]!.body };
    let messages: any[] = [];
    for (const part of parts) messages = [...messages.slice(0, part.from), ...(Array.isArray(part.body.messages) ? part.body.messages : [])];
    return { ...parts.at(-1)!.body, messages };
  }

  /** One record by its ref, verified against the hash in the ref. */
  async read(ref: string): Promise<TrajectoryLine> {
    const locator = parseRef(ref);
    return this.readAt(await this.pathOf(locator.file), locator);
  }

  private readAt(path: string, { offset, length, sha256: expected }: ReturnType<typeof parseRef>): TrajectoryLine {
    const buffer = Buffer.alloc(length + 1);
    let fd: number;
    try { fd = openSync(join(this.root, path), 'r'); }
    catch (error) { throw new TrajectoryError('trajectory_truncated', `${path}: file is missing`, { cause: error }); }
    try {
      const read = readSync(fd, buffer, 0, length + 1, offset);
      if (read < length + 1) throw new TrajectoryError('trajectory_truncated', `${path}: ends before offset ${offset + length + 1}`);
    } finally { closeSync(fd); }
    const text = buffer.subarray(0, length);
    if (buffer[length] !== 0x0a || sha256(text) !== expected) throw new TrajectoryError('trajectory_corrupt', `${path}: record at offset ${offset} does not match its hash`);
    return JSON.parse(text.toString('utf8')) as TrajectoryLine;
  }

  /** Whether the file holding `ref` still resolves: it has an entry and retention has not expired it. */
  async live(ref: string): Promise<boolean> {
    const file = parseRef(ref).file;
    const handle = this.handles.get(file);
    return Boolean(handle && !handle.closed) || fileLive(this.pg, file);
  }

  /**
   * Every record of a file, with the whole chain verified: sequence numbers, each prev against the line before it and,
   * for a closed file, the record count, size and last hash recorded when it was closed.
   */
  async lines(file: string): Promise<TrajectoryLine[]> {
    const entry = await fileEntry(this.pg, file);
    if (!entry) throw new TrajectoryError('trajectory_missing', file);
    if (entry.expired_at) throw new TrajectoryError('trajectory_expired', `${entry.path}: removed after its retention window (${entry.expired_at})`);
    const scanned = await scan(join(this.root, entry.path));
    if (scanned.error) throw scanned.error;
    if (scanned.partial) throw new TrajectoryError('trajectory_truncated', `${entry.path}: last line is incomplete`);
    if (entry.closed_at && (scanned.lines.length !== Number(entry.records) || scanned.bytes !== Number(entry.bytes) || (scanned.last ?? null) !== (entry.last_sha256 ?? null))) {
      throw new TrajectoryError(scanned.bytes < Number(entry.bytes) ? 'trajectory_truncated' : 'trajectory_corrupt',
        `${entry.path}: ${scanned.lines.length} records and ${scanned.bytes} bytes, closed with ${entry.records} and ${entry.bytes}`);
    }
    return scanned.lines;
  }

  /** Closes the file of a scope (a run ended); its entry gets the record count, size, last hash and type counts. */
  close(key: string): void {
    const handle = this.open.get(key);
    if (handle) this.finish(handle);
  }

  /** Closes every open file; for shutdown. `drain()` waits until their entries are written. */
  closeAll(): void {
    this.closed = true;
    this.sweepStopped = true;
    if (this.timer) clearInterval(this.timer);
    for (const handle of [...this.open.values()]) this.finish(handle);
  }

  /** Closes every open file and waits until the index has everything this process wrote, totals included. */
  async drain(): Promise<void> {
    this.closeAll();
    await this.settle();
    await this.usage.stop();
  }

  /** Stops any in-flight orphan sweep and waits for it to finish cleanly before shutdown. */
  stopSweep(): Promise<void> {
    this.sweepStopped = true;
    return this.sweeping ? this.sweeping.then(() => {}, () => {}) : Promise.resolve();
  }

  /** Removes expired results in the background, with shutdown waiting for the pass. */
  sweepResults(): void {
    void this.track(this.results.sweep().catch(error => console.error('[tool-results] cleanup failed:', error)));
  }

  /** Waits for pending fdatasync, descriptor closes, index writes and any active orphan sweep; tests and shutdown. */
  async settle(): Promise<void> {
    await this.written();
    await Promise.all([...this.handles.values()].map(handle => handle.chain));
    if (this.sweeping) await this.sweeping.then(() => {}, () => {});
  }
  /** Waits until every index write started so far (and the writes they started) is answered. */
  private async written(): Promise<void> {
    while (this.writes.size) await Promise.allSettled([...this.writes]);
  }

  /**
   * Writes the file and commits the project's index before exposing a reference. Blob indexing remains independent
   * of task transactions, so the file and its index survive a task rollback.
   */
  async putBlob(value: unknown, repositoryId: string): Promise<{ $blob: string; bytes: number }> {
    const text = JSON.stringify(value), bytes = Buffer.byteLength(text), hash = sha256(text), path = this.blobPath(hash);
    const added = await this.track(this.pg.independentSql.begin(async sql => {
      await lockBlob(sql, hash);
      if (!existsSync(path)) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`, fd = openSync(temporary, 'wx', 0o600);
        try { writeAll(fd, Buffer.from(text)); fdatasyncSync(fd); } finally { closeSync(fd); }
        renameSync(temporary, path);
      }
      return insertBlob(sql, repositoryId, hash, bytes);
    }));
    if (added) this.usage.add(repositoryId, 'blobs', 1, bytes);
    return { $blob: hash, bytes };
  }

  /** Whether the project's index holds the blob. */
  blobIndexed(repositoryId: string, hash: string): Promise<boolean> {
    return blobHeld(this.pg, repositoryId, hash);
  }

  /** A stored blob's value, verified against its hash. */
  getBlob(hash: string): unknown {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new TrajectoryError('trajectory_ref_invalid', String(hash).slice(0, 80));
    let data: Buffer;
    try { data = readFileSync(this.blobPath(hash)); } catch (error) { throw new TrajectoryError('trajectory_truncated', `blob ${hash} is missing`, { cause: error }); }
    if (sha256(data) !== hash) throw new TrajectoryError('trajectory_corrupt', `blob ${hash} does not match its hash`);
    return JSON.parse(data.toString('utf8'));
  }

  private blobPath(hash: string) { return join(this.blobs, 'sha256', hash.slice(0, 2), hash); }

  /**
   * Marks closed files expired after their retention window (#671): their refs read as expired from then on, and their
   * bytes and record counts move in the totals from files and records to 'expired'. Returns the files this marked; the
   * caller removes them and marks the entries deleted (deleted()). Entries and the rows that refer to them stay.
   */
  async expire(files: { id: string }[]): Promise<FileTotals[]> {
    const expired = await expireFiles(this.pg, files.map(file => String(file.id)), new Date().toISOString());
    for (const file of expired) {
      const repository = file.repository_id ?? '', bytes = Number(file.bytes ?? 0);
      this.usageOf(repository, -1, -bytes, file.counts, -1);
      this.usage.add(repository, 'expired', 1, bytes);
    }
    return expired;
  }
  /** Removes the file of an expired entry from disk and records it; a file already gone is fine. */
  async deleted(file: { id: string; path: string }): Promise<void> {
    const path = resolve(this.root, file.path);
    if (!path.startsWith(this.root + sep)) throw new TrajectoryError('trajectory_ref_invalid', file.path);
    // Off the event loop: freeing a large file's blocks can take a while.
    await rmAsync(path, { force: true });
    await markFileDeleted(this.pg, file.id, new Date().toISOString());
  }

  /** Records a failure the cleanup could not act on; returns what it could not remove, for a caller that retries. */
  private cleanupFailed(where: { repository_id?: string; conversation_id?: string }, error: unknown): string {
    const target = where.repository_id ?? where.conversation_id;
    console.error('[trajectories] cleanup failed for ' + target + ':', error);
    this.onCleanupFailure?.(where, error);
    return target + ': ' + (error instanceof Error ? error.message : String(error));
  }

  /**
   * Removes the files of a deleted project or conversation and their entries; their totals are taken back. This runs
   * after the caller's rows committed, so it never rejects: a file that cannot be removed is recorded through
   * onCleanupFailure (the store audits it) and the rest of the cleanup still runs (#771). It returns what it could not
   * remove, one entry per failure and none when everything went: a caller that must not leave a file behind (a
   * conversation's purge) reads it, the others ignore it.
   */
  async remove(where: { repository_id?: string; conversation_id?: string }): Promise<string[]> {
    const failed: string[] = [];
    const [column, value] = where.repository_id !== undefined ? ['repository_id', where.repository_id] as const : ['conversation_id', where.conversation_id!] as const;
    try { await this.results.remove(column, value); } catch (error) { failed.push(this.cleanupFailed(where, error)); }
    for (const handle of [...this.open.values()]) if ((handle.scope as any)[column] === value) this.finish(handle);
    try {
      // The closes just started land before the entries go, so none of them writes an entry back.
      await this.written();
      // A project's totals go with it: its changes not written yet are dropped once a batch being written landed.
      if (where.repository_id !== undefined) await this.usage.forget(where.repository_id);
      // Rows first: a process that dies between the two steps leaves a byte on disk that no entry names any more, never a
      // row whose file this process already removed (#787). The opposite case — a file removed behind the store's back —
      // is what sweepOrphans() collects.
      const rows = await deleteFilesOf(this.pg, column, value);
      for (const row of rows) {
        // A conversation's files count in their project's totals; a removed project's totals are deleted below.
        if (where.conversation_id !== undefined) {
          // An expired file's totals were already moved to 'expired' (expire()); they leave from there.
          if (row.expired_at) this.usage.add(String(row.repository_id ?? ''), 'expired', -1, -Number(row.bytes ?? 0));
          else if (row.bytes !== null) this.usageOf(String(row.repository_id ?? ''), -1, -Number(row.bytes), row.counts, -1);
        }
        this.handles.delete(row.id);
      }
      if (where.repository_id !== undefined) {
        try { rmSync(join(this.root, segment(where.repository_id)), { recursive: true, force: true }); }
        catch (error) { failed.push(this.cleanupFailed(where, error)); }
        // A conversation turn lives under conversations/<conversation_id>/ rather than under the project's own directory,
        // and one conversation can hold the turns of several projects (one chat holds a grant per project), so this deletes
        // the project's own turn files by path and drops the conversation directory only when no entry refers to it any
        // more (#787).
        for (const row of rows) {
          if (!row.conversation_id) continue;
          try { rmSync(join(this.root, row.path), { force: true }); }
          catch (error) { failed.push(this.cleanupFailed({ conversation_id: row.conversation_id, repository_id: where.repository_id }, error)); }
        }
        const conversations = [...new Set(rows.map(row => row.conversation_id).filter((id): id is string => !!id))], held = await conversationsWithFiles(this.pg, conversations);
        for (const conversation of conversations) {
          if (held.has(conversation)) continue;
          try { rmSync(join(this.root, 'conversations', segment(conversation)), { recursive: true, force: true }); }
          catch (error) { failed.push(this.cleanupFailed({ conversation_id: conversation, repository_id: where.repository_id }, error)); }
        }
        // The project's blobs; a file another project also stored stays for that project. Nothing of the project is left:
        // its totals go too (a conversation's file only adjusts its project's totals).
        const hashes = await deleteProjectBlobs(this.pg, where.repository_id);
        await deleteUsage(this.pg, where.repository_id);
        for (const hash of hashes) {
          try { await removeUnheldBlob(this.pg, hash, () => rmSync(this.blobPath(hash), { force: true })); }
          catch (error) { failed.push(this.cleanupFailed(where, error)); }
        }
      }
      else {
        try { rmSync(join(this.root, 'conversations', segment(where.conversation_id)), { recursive: true, force: true }); }
        catch (error) { failed.push(this.cleanupFailed(where, error)); }
      }
    } catch (error) { failed.push(this.cleanupFailed(where, error)); }
    return failed;
  }

  /**
   * Removes what a conversation holds from before a cutoff while the conversation itself stays (a channel history clean,
   * #56): the entries and files of the turns `turns`, and the tool results it registered before `before`. A file a
   * ledger row still points at stays. Like remove(), this runs after the caller's rows committed and never rejects: a
   * file that cannot be removed is recorded through onCleanupFailure and named in the result.
   */
  async removeBefore(where: { conversation_id: string; before: Date; turns: readonly string[] }): Promise<string[]> {
    const failed: string[] = [], target = { conversation_id: where.conversation_id };
    try { await this.results.removeBefore(where.conversation_id, where.before); } catch (error) { failed.push(this.cleanupFailed(target, error)); }
    if (!where.turns.length) return failed;
    const turns = new Set(where.turns);
    for (const handle of [...this.open.values()]) {
      if (handle.scope.conversation_id === where.conversation_id && handle.scope.turn_id !== null && turns.has(handle.scope.turn_id)) this.finish(handle);
    }
    try {
      // The closes just started land before the entries go, so none of them writes an entry back.
      await this.written();
      // Rows first, as in remove(); the conversation's directory stays: the conversation does, and a turn of it that is
      // still running opens its next file there.
      const rows = await deleteTurnFilesOf(this.pg, where.conversation_id, [...turns]);
      for (const row of rows) {
        if (row.expired_at) this.usage.add(String(row.repository_id ?? ''), 'expired', -1, -Number(row.bytes ?? 0));
        else if (row.bytes !== null) this.usageOf(String(row.repository_id ?? ''), -1, -Number(row.bytes), row.counts, -1);
        this.handles.delete(row.id);
      }
      for (const row of rows) {
        try { rmSync(join(this.root, row.path), { force: true }); }
        catch (error) { failed.push(this.cleanupFailed(target, error)); }
      }
    } catch (error) { failed.push(this.cleanupFailed(target, error)); }
    return failed;
  }

  /**
   * Deletes the live entries whose file is gone, the counterpart of remove(): a file removed behind the store's back
   * would otherwise be read as a truncated one instead of an absent one (#787).
   * An entry retention expired on purpose is not an orphan: its file is meant to be gone and the entry stays, so a ref
   * of it reads as expired instead of the work running again (#803). Sweeping it would also take its totals back twice.
   *
   * Runs in primary-key pages with bounded stat concurrency, and uses a re-entrancy guard against overlapping timer ticks.
   */
  sweepOrphans(options?: { batchSize?: number; concurrency?: number }): Promise<number> {
    if (this.sweeping) return this.sweeping;
    if (this.closed || this.sweepStopped) return Promise.resolve(0);
    const run = this.runSweepOrphans(options).finally(() => {
      if (this.sweeping === run) this.sweeping = null;
    });
    this.sweeping = run;
    return run;
  }

  /**
   * O(1) root health check (#803): verifies the trajectories root is readable and contains at least one entry without
   * enumerating the full directory (avoids O(batches * entries) I/O amplification during large orphan cleanups).
   */
  private async rootHasEntries(phase: 'skipped' | 'aborted', liveCount?: number): Promise<boolean> {
    let dir: Awaited<ReturnType<typeof opendirAsync>>;
    try { dir = await opendirAsync(this.root); }
    catch (error) {
      console.error(`[trajectories] orphan sweep ${phase}, the root cannot be listed:`, (error as NodeJS.ErrnoException).code);
      return false;
    }
    try {
      const first = await dir.read();
      if (!first) {
        if (liveCount !== undefined) console.error(`[trajectories] orphan sweep ${phase}, the root is empty while entries exist:`, liveCount);
        else console.error(`[trajectories] orphan sweep ${phase}, the root is empty while entries exist`);
        return false;
      }
      return true;
    } catch (error) {
      console.error(`[trajectories] orphan sweep ${phase}, the root cannot be listed:`, (error as NodeJS.ErrnoException).code);
      return false;
    } finally {
      await dir.close().catch(() => {});
    }
  }

  private async runSweepOrphans(options?: { batchSize?: number; concurrency?: number }): Promise<number> {
    const batchSize = Math.max(1, Math.floor(options?.batchSize ?? 500));
    const concurrency = Math.max(1, Math.floor(options?.concurrency ?? 32));
    const stopped = () => this.closed || this.sweepStopped;
    // A root that cannot be read is not an empty root: a permission change, an absent mount or a restore that brought
    // the database without the file tree would otherwise make every entry look like an orphan in one pass (#803).
    try { await statAsync(this.root); }
    catch (error) {
      console.error('[trajectories] orphan sweep skipped, the root cannot be read:', (error as NodeJS.ErrnoException).code);
      return 0;
    }
    if (stopped()) return 0;
    let lastId: string | null = null;
    let rootChecked = false;
    let swept = 0;
    for (;;) {
      if (stopped()) return swept;
      const rows = await liveFilesAfter(this.pg, lastId, batchSize);
      if (!rows.length) return swept;
      lastId = rows.at(-1)!.id;
      // The constructor recreates the root, so a restore that brought the database without the file tree leaves an empty
      // root next to live entries — every entry would read as an orphan in that one pass (#803).
      if (!rootChecked) {
        if (!await this.rootHasEntries('skipped', rows.length)) return 0;
        if (stopped()) return swept;
        rootChecked = true;
      }
      // Only a path that is not there is missing: a file the process cannot inspect (EACCES, EIO) still exists, and its
      // entry is the only reference to it (#803). A file this process has open is never missing.
      const missing: string[] = [];
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
        while (cursor < rows.length && !stopped()) {
          const row = rows[cursor++]!;
          try { await statAsync(join(this.root, row.path)); }
          catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if ((code === 'ENOENT' || code === 'ENOTDIR') && !this.handles.has(row.id)) missing.push(row.id);
          }
        }
      }));
      if (stopped()) return swept;
      if (missing.length) {
        // Re-verify the root via O(1) stat + first-entry check before deleting a batch in case the mount disappeared or
        // was cleared mid-sweep (#803).
        try { await statAsync(this.root); }
        catch (error) {
          console.error('[trajectories] orphan sweep aborted, the root cannot be read:', (error as NodeJS.ErrnoException).code);
          return swept;
        }
        if (stopped() || !await this.rootHasEntries('aborted') || stopped()) return swept;
        // The delete re-checks the entry is live, so one expired or removed meanwhile is neither deleted nor taken back twice.
        for (const live of await deleteMissingFiles(this.pg, missing)) {
          if (live.bytes !== null) this.usageOf(live.repository_id ?? '', -1, -live.bytes, live.counts, -1);
          this.handles.delete(live.id);
          swept++;
        }
      }
      if (rows.length < batchSize) return swept;
    }
  }

  /**
   * Closes the entries a stopped process left open: drops an incomplete last line, verifies the chain and records
   * the anchor. A file that fails verification is closed with what verified, and its entry says so in counts. A file
   * another process that is alive has open is left to it. Runs in the background, one file at a time.
   */
  async seal(): Promise<number> {
    let sealed = 0;
    const entries = await openFiles(this.pg), self = this.owner.id();
    const others = [...new Set(entries.map(entry => entry.owner).filter((owner): owner is string => !!owner && owner !== self))];
    const gone = new Set(others.length ? await this.owner.orphaned(others) : []);
    for (const entry of entries) {
      if (this.closed) return sealed;
      // Its writer is this process (a close that did not land) or a process that is gone; or it came from the import.
      if (this.handles.has(entry.id) || (entry.owner && entry.owner !== self && !gone.has(entry.owner))) continue;
      const path = join(this.root, entry.path), scanned = await scan(path);
      if (scanned.partial && !scanned.error) await truncateFile(path, scanned.bytes);
      const counts: FileCounts = {};
      for (const line of scanned.lines) { const count = (counts[line.type] as [number, number]) ?? [0, 0]; count[0]++; count[1] += line.bytes; counts[line.type] = count; }
      if (scanned.error) counts.unverified = true;
      if (await sealFile(this.pg, entry.id, { closed_at: new Date().toISOString(), bytes: scanned.bytes, records: scanned.lines.length, last_sha256: scanned.last, counts })) {
        this.usageOf(entry.repository_id ?? '', 1, scanned.bytes, counts, 1);
        sealed++;
      }
    }
    return sealed;
  }

  /** Removes the temporary directory of an in-memory database. */
  dispose(): void { this.closeAll(); if (this.temporary) void this.settle().then(() => rmSync(this.root, { recursive: true, force: true })); }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.writes.add(promise);
    const done = () => { this.writes.delete(promise); };
    promise.then(done, done);
    return promise;
  }

  private handle(scope: TrajectoryScope): Handle {
    const current = this.open.get(scope.key);
    if (current && !current.closed && !current.broken) return current;
    // A new file never reuses a path: a closed run, a rolled-back open or a crash may have left one there.
    let relative = scope.path + '.jsonl';
    for (let n = 2; existsSync(join(this.root, relative)); n++) relative = `${scope.path}.${n}.jsonl`;
    const absolute = join(this.root, relative);
    if (!absolute.startsWith(this.root + sep)) throw new TrajectoryError('trajectory_ref_invalid', relative);
    mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
    const fd = openSync(absolute, 'ax', 0o600), id = randomBytes(8).toString('hex');
    const entry: NewFile = { id, repository_id: scope.repository_id, task_id: scope.task_id, run_id: scope.run_id, conversation_id: scope.conversation_id,
      turn_id: scope.turn_id, path: relative, owner: this.owner.id(), created_at: new Date().toISOString() };
    // The entry is written now, on its own: it does not depend on the transaction of the caller whose record opened it.
    const indexing = this.track(insertFile(this.pg, entry));
    indexing.catch(error => console.error('[trajectories] entry of ' + relative + ' not written yet:', (error as Error)?.message ?? error));
    const handle: Handle = { id, scope, entry, indexing, indexedOk: false, path: relative, fd, seq: 0, last: null, bytes: 0, records: 0, counts: {}, used: Date.now(),
      closed: false, broken: false, chain: Promise.resolve() };
    this.open.set(scope.key, handle); this.handles.set(id, handle);
    return handle;
  }

  private finish(handle: Handle) {
    if (handle.closed) return;
    handle.closed = true;
    if (this.open.get(handle.scope.key) === handle) this.open.delete(handle.scope.key);
    const repository = handle.scope.repository_id ?? '', closing: Closing = { closed_at: new Date().toISOString(), bytes: handle.bytes, records: handle.records,
      last_sha256: handle.last, counts: { ...handle.counts } };
    // The entry is closed after it was written (or written closed when that failed); a close that does not land leaves
    // the entry open, and the sealer closes it from the file.
    const closingEntry = this.track(handle.indexing.catch(() => {}).then(() => closeFile(this.pg, handle.entry, closing)).then(changed => {
      handle.indexedOk = true;
      if (changed) this.usageOf(repository, 1, handle.bytes, closing.counts, 1);
    }).catch(error => console.error('[trajectories] close of ' + handle.path + ' not recorded:', (error as Error)?.message ?? error)));
    // The descriptor closes after pending syncs.
    handle.chain = handle.chain.then(() => new Promise<void>(done => fdatasync(handle.fd, () => closeAsync(handle.fd, () => done()))));
    void Promise.all([handle.chain, closingEntry]).then(() => { if (this.handles.get(handle.id) === handle) this.handles.delete(handle.id); });
  }

  private usageOf(repository: string, files: number, bytes: number, counts: FileCounts, sign: number) {
    this.usage.add(repository, 'files', files, bytes);
    for (const [type, value] of Object.entries(counts)) if (Array.isArray(value)) this.usage.add(repository, 'records:' + type, sign * value[0], sign * value[1]);
  }

  private async pathOf(file: string): Promise<string> {
    const handle = this.handles.get(file);
    // Closed files can expire in another process. Resolve their current entry rather than caching it.
    if (handle && !handle.closed) return handle.path;
    const row = await fileLocation(this.pg, file);
    if (!row) throw new TrajectoryError('trajectory_missing', file);
    if (row.expired_at) throw new TrajectoryError('trajectory_expired', `${row.path}: removed after its retention window (${row.expired_at})`);
    return row.path;
  }

  private closeIdle() {
    const before = Date.now() - this.idleMs;
    for (const handle of [...this.open.values()]) if (handle.used < before) { try { this.finish(handle); } catch (error) { console.error('[trajectories] close failed:', error); } }
  }
}

/** The file of one task run. */
export function runScope(repositoryId: string, taskId: string, runId: string): TrajectoryScope {
  return { key: 'run:' + runId, path: `${segment(repositoryId)}/${segment(taskId)}/${segment(runId)}`, repository_id: repositoryId, task_id: taskId, run_id: runId,
    conversation_id: null, turn_id: null };
}

/** The file of one Manager dispatch attempt for an event. */
export function dispatchScope(repositoryId: string, eventId: string, attempt: number): TrajectoryScope {
  return { key: `dispatch:${eventId}:${attempt}`, path: `${segment(repositoryId)}/dispatch/${segment(eventId)}-${attempt}`, repository_id: repositoryId, task_id: null,
    run_id: null, conversation_id: null, turn_id: null };
}

/**
 * The small fields of a payload that stay in its database column once the body is in a file: top-level numbers,
 * booleans, null and strings of at most 256 characters, and (one level down) the same of nested objects, so existing
 * queries on type, code, state, workspace_id, error or tree_sha keep working. `clipped` names strings kept up to 8000
 * characters (head and tail beyond that) instead of dropped: a log's detail is its reason, read by the task list.
 */
export function payloadHeader(value: any, clipped: string[] = [], depth = 1): any {
  if (Array.isArray(value)) return null;
  if (!value || typeof value !== 'object') return typeof value === 'string' && value.length > 256 ? null : value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === null || typeof item === 'number' || typeof item === 'boolean') out[key] = item;
    else if (typeof item === 'string') { if (item.length <= 256) out[key] = item; else if (clipped.includes(key)) out[key] = item.length <= 8000 ? item : item.slice(0, 4000) + ' … ' + item.slice(-3997); }
    else if (depth > 0 && typeof item === 'object' && !Array.isArray(item)) out[key] = payloadHeader(item, clipped, depth - 1);
  }
  return out;
}

function writeAll(fd: number, bytes: Buffer) {
  for (let written = 0; written < bytes.length;) written += writeSync(fd, bytes, written, bytes.length - written);
}

async function truncateFile(path: string, bytes: number) {
  const file = await openAsync(path, 'r+');
  try { await file.truncate(bytes); await file.datasync(); } finally { await file.close(); }
}

/**
 * Reads a file line by line, asynchronously, and verifies its chain. Stops at the first line that fails; error says
 * why. partial: the file ends in an incomplete line (bytes counts only complete lines).
 */
export async function scan(path: string): Promise<{ lines: (TrajectoryLine & { bytes: number })[]; bytes: number; last: string | null; partial: boolean; error?: TrajectoryError }> {
  const lines: (TrajectoryLine & { bytes: number })[] = [];
  let file;
  try { file = await openAsync(path, 'r'); }
  catch { return { lines, bytes: 0, last: null, partial: false }; }
  let bytes = 0, last: string | null = null, rest = Buffer.alloc(0);
  try {
    const chunk = Buffer.alloc(1 << 20);
    for (let position = 0; ;) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      let buffer = Buffer.concat([rest, chunk.subarray(0, bytesRead)]), start = 0;
      for (let end = buffer.indexOf(0x0a); end >= 0; end = buffer.indexOf(0x0a, start)) {
        const text = buffer.subarray(start, end);
        let line: TrajectoryLine;
        try { line = JSON.parse(text.toString('utf8')); } catch { return { lines, bytes, last, partial: false, error: new TrajectoryError('trajectory_corrupt', `${path}: line ${lines.length + 1} is not JSON`) }; }
        if (line.seq !== lines.length + 1 || (line.prev ?? null) !== last) return { lines, bytes, last, partial: false, error: new TrajectoryError('trajectory_corrupt', `${path}: line ${lines.length + 1} breaks the chain`) };
        last = sha256(text); bytes += end - start + 1; lines.push({ ...line, bytes: end - start + 1 });
        start = end + 1;
      }
      rest = Buffer.from(buffer.subarray(start));
    }
  } finally { await file.close(); }
  return { lines, bytes, last, partial: rest.length > 0 };
}
