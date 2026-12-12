import { closeSync, existsSync, fdatasync, close as closeAsync, ftruncateSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs';
import { open as openAsync, rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';

// The manager's trajectory files: the input and result of every runner call it records, appended to JSONL files under
// its data volume, one per project and task workspace (lifecycle calls without one share the project's file). The
// ledger (operations) keeps the call's state and a ref "<file>:<offset>:<length>:<sha256 of the line>" per body. The
// format and rules are those of the control plane's src/storage/trajectories.ts (docs/design/storage-and-knowledge.md): a line is
// {"seq","at","type","id","prev","data"} with prev the sha256 of the line before it; trajectory_files (PostgreSQL) gets
// one insert when a file is opened and one update when it is closed; appending never writes the database; the line is
// written (and, for a result a repeated call replays, synced) and its file indexed before the row that points to it is
// written.

const sha256 = value => createHash('sha256').update(value).digest('hex');
export const segment = value => String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120) || '_';
const refPattern = /^([a-f0-9]{16}):(\d+):(\d+):([a-f0-9]{64})$/;

export class TrajectoryError extends Error {
  constructor(code, detail) { super(code + ': ' + detail); this.code = code; this.detail = detail; }
}
export function parseRef(ref) {
  const match = refPattern.exec(String(ref));
  if (!match) throw new TrajectoryError('trajectory_ref_invalid', String(ref).slice(0, 120));
  return { file: match[1], offset: Number(match[2]), length: Number(match[3]), sha256: match[4] };
}

const json = value => value === null || value === undefined ? null : JSON.stringify(value);

/**
 * Adds changes to trajectory_usage in the caller's transaction: `changes` holds [repository, kind, count, bytes] rows,
 * summed per (repository, kind) first because one statement may change each row only once.
 */
export async function addUsage(sql, changes) {
  const sums = new Map();
  for (const [repository, kind, count, bytes] of changes) {
    if (!count && !bytes) continue;
    const key = repository + '\0' + kind, row = sums.get(key) ?? [repository, kind, 0, 0];
    row[2] += count; row[3] += bytes; sums.set(key, row);
  }
  if (!sums.size) return;
  const rows = [...sums.values()];
  await sql`INSERT INTO trajectory_usage (repository_id, kind, count, bytes)
    SELECT * FROM unnest(${rows.map(row => row[0])}::text[], ${rows.map(row => row[1])}::text[], ${rows.map(row => row[2])}::bigint[], ${rows.map(row => row[3])}::bigint[])
    ON CONFLICT (repository_id, kind) DO UPDATE SET count = trajectory_usage.count + excluded.count, bytes = trajectory_usage.bytes + excluded.bytes`;
}
/** The usage rows of a file's totals, added (sign 1) when it closes or taken off (sign -1) when it expires. */
function fileUsage(repository, bytes, counts, sign) {
  const rows = [[repository, 'files', sign, sign * Number(bytes ?? 0)]];
  for (const [type, value] of Object.entries(counts ?? {})) if (Array.isArray(value)) rows.push([repository, 'records:' + type, sign * value[0], sign * value[1]]);
  return rows;
}

export class Trajectories {
  /** db: the manager's Database (manager/database.mjs). */
  constructor(db, root, idleMs = 30 * 60_000) {
    this.db = db; this.root = resolve(root); this.idleMs = idleMs;
    this.open = new Map(); this.handles = new Map();
    // Index writes not answered yet (entries and closes); settle() waits for them.
    this.writes = new Set();
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.timer = setInterval(() => this.closeIdle(), Math.min(idleMs, 60_000)); this.timer.unref?.();
  }
  /** The file of a project's runner calls for one task workspace; lifecycle calls go to the project's file. */
  static scope(repositoryId, workspaceId) {
    const own = workspaceId ? segment(workspaceId) : 'project';
    return { key: `${repositoryId}:${own}`, path: `${segment(repositoryId)}/${own}`, repository_id: String(repositoryId), workspace_id: workspaceId ?? null };
  }
  /** Appends one line and returns its ref. A row that keeps the ref is written after `indexed(ref)` (or `sync`). */
  append(scope, type, id, data) {
    const handle = this.handle(scope);
    const line = JSON.stringify({ seq: handle.seq + 1, at: new Date().toISOString(), type, id: String(id), prev: handle.last, data: data ?? null });
    const bytes = Buffer.from(line + '\n');
    try { for (let written = 0; written < bytes.length;) written += writeSync(handle.fd, bytes, written, bytes.length - written); }
    catch (error) { try { ftruncateSync(handle.fd, handle.bytes); } catch { handle.broken = true; void this.finish(handle); } throw error; }
    const offset = handle.bytes, digest = sha256(line);
    handle.bytes += bytes.length; handle.seq++; handle.records++; handle.last = digest; handle.used = Date.now();
    const count = handle.counts[type] ?? [0, 0]; count[0]++; count[1] += bytes.length; handle.counts[type] = count;
    return `${handle.id}:${offset}:${bytes.length - 1}:${digest}`;
  }
  /** Resolves once the entry of the file holding `ref` is in the database; rejects when it cannot be written. */
  async indexed(ref) {
    const handle = this.handles.get(parseRef(ref).file);
    if (!handle || handle.indexedOk) return;
    const first = handle.indexing;
    try { await first; }
    catch {
      if (handle.indexing === first) handle.indexing = this.track(this.insertEntry(handle));
      await handle.indexing;
    }
    handle.indexedOk = true;
  }
  /** Waits until the file holding ref is on disk (fdatasync) and indexed; for records a repeated call replays. */
  async sync(ref) {
    const handle = this.handles.get(parseRef(ref).file);
    if (!handle) return;
    if (handle.closed) { await handle.chain; return this.indexed(ref); }
    const done = handle.chain.then(() => new Promise((ok, fail) => fdatasync(handle.fd, error => error ? fail(error) : ok())));
    handle.chain = done.catch(() => {});
    await done;
    await this.indexed(ref);
  }
  async read(ref) {
    const { file, offset, length, sha256: expected } = parseRef(ref), path = await this.pathOf(file), buffer = Buffer.alloc(length + 1);
    let fd;
    try { fd = openSync(join(this.root, path), 'r'); } catch { throw new TrajectoryError('trajectory_truncated', `${path}: file is missing`); }
    try { if (readSync(fd, buffer, 0, length + 1, offset) < length + 1) throw new TrajectoryError('trajectory_truncated', `${path}: ends before offset ${offset + length + 1}`); }
    finally { closeSync(fd); }
    const text = buffer.subarray(0, length);
    if (buffer[length] !== 0x0a || sha256(text) !== expected) throw new TrajectoryError('trajectory_corrupt', `${path}: record at offset ${offset} does not match its hash`);
    return JSON.parse(text.toString('utf8'));
  }
  close(key) { const handle = this.open.get(key); if (handle) void this.finish(handle); }
  closeAll() { clearInterval(this.timer); for (const handle of [...this.open.values()]) void this.finish(handle); }
  /** Waits for the files' syncs and closes and for the index writes in flight. */
  async settle() {
    await Promise.all([...this.handles.values()].map(handle => handle.chain));
    await Promise.allSettled([...this.writes]);
  }
  /**
   * Closes the entries a stopped process left open: drops an incomplete last line, verifies the chain, anchors it. The
   * manager is the only process of its database, so every open entry that is not a file of this process is left over.
   */
  async seal() {
    let sealed = 0;
    for (;;) {
      const entries = await this.db.sql`SELECT id, repository_id, path FROM trajectory_files WHERE closed_at IS NULL ORDER BY created_at`;
      const entry = entries.find(row => !this.handles.has(row.id));
      if (!entry) return sealed;
      const path = join(this.root, entry.path), scanned = await scan(path);
      if (scanned.partial && !scanned.error) { const file = await openAsync(path, 'r+'); try { await file.truncate(scanned.bytes); await file.datasync(); } finally { await file.close(); } }
      const counts = {};
      for (const line of scanned.lines) { const count = counts[line.type] ?? [0, 0]; count[0]++; count[1] += line.bytes; counts[line.type] = count; }
      if (scanned.error) counts.unverified = true;
      await this.db.transaction(async sql => {
        const [closed] = await sql`UPDATE trajectory_files SET closed_at = ${new Date()}, bytes = ${scanned.bytes}, records = ${scanned.lines.length},
          last_sha256 = ${scanned.last}, counts = ${json(counts)}::text::jsonb WHERE id = ${entry.id} AND closed_at IS NULL RETURNING id`;
        if (closed) await addUsage(sql, fileUsage(entry.repository_id, scanned.bytes, counts, 1));
      });
      sealed++;
    }
  }
  handle(scope) {
    const current = this.open.get(scope.key);
    if (current && !current.closed && !current.broken) return current;
    let relative = scope.path + '.jsonl';
    for (let n = 2; existsSync(join(this.root, relative)); n++) relative = `${scope.path}.${n}.jsonl`;
    const absolute = join(this.root, relative);
    if (!absolute.startsWith(this.root + sep)) throw new TrajectoryError('trajectory_ref_invalid', relative);
    mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
    const handle = { id: randomBytes(8).toString('hex'), scope, path: relative, fd: openSync(absolute, 'ax', 0o600), seq: 0, last: null, bytes: 0, records: 0, counts: {},
      created_at: new Date(), used: Date.now(), closed: false, broken: false, chain: Promise.resolve(), indexing: null, indexedOk: false };
    // The entry is written outside any transaction: the file exists whatever a caller decides.
    handle.indexing = this.track(this.insertEntry(handle));
    handle.indexing.catch(() => {});
    this.open.set(scope.key, handle); this.handles.set(handle.id, handle);
    return handle;
  }
  insertEntry(handle) {
    return this.db.pool`INSERT INTO trajectory_files (id, repository_id, workspace_id, path, created_at)
      VALUES (${handle.id}, ${handle.scope.repository_id}, ${handle.scope.workspace_id}, ${handle.path}, ${handle.created_at}) ON CONFLICT (id) DO NOTHING`;
  }
  /** Closes the file: no more lines; its anchor and totals are written once, in one transaction. */
  finish(handle) {
    if (handle.closed) return handle.closing;
    handle.closed = true;
    if (this.open.get(handle.scope.key) === handle) this.open.delete(handle.scope.key);
    const closing = { at: new Date(), bytes: handle.bytes, records: handle.records, last: handle.last, counts: { ...handle.counts } };
    handle.closing = this.track(this.db.pool.begin(async sql => {
      const values = [closing.at, closing.bytes, closing.records, closing.last, json(closing.counts)];
      let [changed] = await sql`UPDATE trajectory_files SET closed_at = ${values[0]}, bytes = ${values[1]}, records = ${values[2]}, last_sha256 = ${values[3]},
        counts = ${values[4]}::text::jsonb WHERE id = ${handle.id} AND closed_at IS NULL RETURNING id`;
      // An entry whose insert never landed is written closed; one a sealer closed first stays as it is.
      if (!changed) [changed] = await sql`INSERT INTO trajectory_files (id, repository_id, workspace_id, path, created_at, closed_at, bytes, records, last_sha256, counts)
        VALUES (${handle.id}, ${handle.scope.repository_id}, ${handle.scope.workspace_id}, ${handle.path}, ${handle.created_at}, ${values[0]}, ${values[1]}, ${values[2]}, ${values[3]}, ${values[4]}::text::jsonb)
        ON CONFLICT (id) DO NOTHING RETURNING id`;
      if (changed) await addUsage(sql, fileUsage(handle.scope.repository_id, closing.bytes, closing.counts, 1));
    })).catch(error => { console.error(`[manager] closing trajectory file ${handle.path} failed:`, error); });
    handle.chain = handle.chain.then(() => new Promise(done => fdatasync(handle.fd, () => closeAsync(handle.fd, () => done()))));
    void Promise.all([handle.chain, handle.closing]).then(() => { if (this.handles.get(handle.id) === handle) this.handles.delete(handle.id); });
    return handle.closing;
  }
  async pathOf(file) {
    const known = this.handles.get(file);
    if (known) return known.path;
    const [row] = await this.db.sql`SELECT path, expired_at FROM trajectory_files WHERE id = ${file}`;
    if (!row) throw new TrajectoryError('trajectory_missing', file);
    if (row.expired_at) throw new TrajectoryError('trajectory_expired', `${row.path}: removed after its retention window (${row.expired_at.toISOString()})`);
    return row.path;
  }
  closeIdle() {
    const before = Date.now() - this.idleMs;
    for (const handle of [...this.open.values()]) if (handle.used < before) void this.finish(handle);
  }
  track(promise) {
    this.writes.add(promise);
    void promise.then(() => this.writes.delete(promise), () => this.writes.delete(promise));
    return promise;
  }
}

const day = 24 * 3600_000;
/** How long a closed file of runner calls is kept unless the settings say otherwise (#671). */
export const defaultRetentionDays = 2;

/**
 * Removes the manager's copies of runner-call bodies once nothing replays them (#671). The manager reads a stored result
 * only to answer a call repeated with the same operation id, which happens while the calling task runs (the runner's
 * journal also covers the first day), and the control plane keeps the same request and result in its own trajectories
 * (task_tools). A file goes once its entry closed longer ago than the window (settings payload_retention, default 2
 * days) and it holds the input of no call still running: one transaction marks the entries expired, so a ref to them
 * reads as expired from then on (a repeated call is answered operation_result_expired, never with another result), and
 * moves their bytes in trajectory_usage from files and records to 'expired'; the marking is a conditional update, so an
 * entry's bytes move once whoever marks it. Then the file is removed and the entry marked deleted. Ledger rows stay as
 * they are, with their header, hash and refs. Files are walked in closed_at order in bounded batches with pauses; a pass
 * runs after the start and every hour, and first removes the files a stopped pass had marked.
 */
export class TrajectoryExpiry {
  constructor(db, trajectories, options = {}) { this.db = db; this.trajectories = trajectories; this.options = options; this.stopped = false; this.timers = new Set(); }
  start() { this.running ??= this.loop().catch(error => console.error('[manager] trajectory expiry stopped:', error)); }
  async stop() { this.stopped = true; for (const done of this.timers) done(); await Promise.all([this.running, this.active]); }
  // The pause between batches holds the process like the pass awaiting it; the hour between passes does not.
  pause(ms, hold = false) {
    if (this.stopped) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); this.timers.delete(done); resolve(); };
      const timer = setTimeout(done, ms); if (!hold) timer.unref?.(); this.timers.add(done);
    });
  }
  async setting(key) { return (await this.db.sql`SELECT value FROM settings WHERE key = ${key}`)[0]?.value ?? null; }
  /** The retention window in whole days. */
  async windowDays() {
    const days = (await this.setting('payload_retention'))?.days;
    return Number.isSafeInteger(days) && days >= 1 ? days : defaultRetentionDays;
  }
  /** For the storage page: the window and the last pass; the totals removed are in trajectory_usage kind 'expired'. */
  async state() {
    const saved = await this.setting('trajectory_expiry');
    return { window_days: await this.windowDays(), last_pass: saved?.last_pass ?? null, last_error: saved?.last_error ?? null };
  }
  async save(value) {
    const { last_pass, last_error } = { ...await this.state(), ...value };
    await this.db.sql`INSERT INTO settings (key, value) VALUES ('trajectory_expiry', ${json({ last_pass, last_error })}::text::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
  }
  async loop() {
    while (!this.stopped) {
      try { await this.pass(); }
      catch (error) {
        console.error('[manager] trajectory expiry pass failed:', error);
        try { await this.save({ last_error: String(error?.message ?? error).slice(0, 300) }); } catch {}
      }
      await this.pause(this.options.idleMs ?? 3600_000);
    }
  }
  /** One pass over the files closed before the window; returns what it removed. */
  pass() {
    return this.active ??= this.expire().finally(() => { this.active = null; });
  }
  async expire() {
    const started = new Date().toISOString(), removed = { files: 0, bytes: 0 };
    await this.removeMarked();
    const before = new Date((this.options.now?.() ?? Date.now()) - await this.windowDays() * day), limit = this.options.batch ?? 20;
    // The cursor keeps closed_at as PostgreSQL's text, so no precision is lost between batches.
    let after = null;
    while (!this.stopped) {
      const began = performance.now(), sql = this.db.sql;
      const batch = await sql`SELECT id, repository_id, path, bytes, closed_at::text AS cursor FROM trajectory_files
        WHERE expired_at IS NULL AND closed_at IS NOT NULL AND closed_at < ${before}
          ${after ? sql`AND (closed_at, id) > (${after.cursor}::timestamptz, ${after.id})` : sql``}
        ORDER BY closed_at, id LIMIT ${limit}`;
      if (!batch.length) break;
      after = batch.at(-1);
      // A file with the input of a call still running stays (its result may still be written elsewhere); the calls
      // running now are few and held in the partial index operations_running. A closed file never gets new lines.
      const busy = new Set((await sql`SELECT input_ref FROM operations WHERE state = 'running'`).map(row => String(row.input_ref).slice(0, 16)));
      const marked = await this.mark(batch.filter(file => !busy.has(file.id) && !this.trajectories.handles.has(file.id)).map(file => file.id));
      await this.remove(marked);
      removed.files += marked.length; removed.bytes += marked.reduce((sum, file) => sum + Number(file.bytes ?? 0), 0);
      await this.pause(Math.max(this.options.pauseMs ?? 50, performance.now() - began), true);
    }
    await this.save({ last_pass: { started_at: started, finished_at: new Date().toISOString(), ...removed }, last_error: null });
    return removed;
  }
  /** Marks the entries expired and moves their totals; returns the entries this call marked. */
  async mark(ids) {
    if (!ids.length) return [];
    return this.db.transaction(async sql => {
      const files = await sql`UPDATE trajectory_files SET expired_at = now() WHERE id = ANY(${ids}::text[]) AND expired_at IS NULL
        RETURNING id, repository_id, path, bytes, counts`;
      await addUsage(sql, files.flatMap(file => [...fileUsage(file.repository_id, file.bytes, file.counts, -1), [file.repository_id, 'expired', 1, Number(file.bytes ?? 0)]]));
      return files;
    });
  }
  /** Removes the files of marked entries, oldest first, and records that they are gone. */
  async remove(files) {
    for (const file of files) {
      const path = resolve(this.trajectories.root, file.path);
      if (!path.startsWith(this.trajectories.root + sep)) throw new TrajectoryError('trajectory_ref_invalid', file.path);
      await rm(path, { force: true });
      await this.db.sql`UPDATE trajectory_files SET deleted_at = now() WHERE id = ${file.id}`;
    }
  }
  async removeMarked() {
    const marked = () => this.db.sql`SELECT id, path FROM trajectory_files WHERE expired_at IS NOT NULL AND deleted_at IS NULL ORDER BY expired_at LIMIT 100`;
    for (let batch = await marked(); batch.length && !this.stopped; batch = await marked()) await this.remove(batch);
  }
}

/** What a ledger row keeps of a call's input once its body is in a file: the call's identity and type. */
export function inputHeader(input) {
  return { operation_id: input?.operation_id ?? null, generation: input?.generation ?? null, ...(input?.request?.type ? { request: { type: input.request.type, workspace_id: input.request.workspace_id ?? null } } : {}) };
}

async function scan(path) {
  const lines = [];
  let file;
  try { file = await openAsync(path, 'r'); } catch { return { lines, bytes: 0, last: null, partial: false }; }
  let bytes = 0, last = null, rest = Buffer.alloc(0);
  try {
    const chunk = Buffer.alloc(1 << 20);
    for (let position = 0; ;) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      const buffer = Buffer.concat([rest, chunk.subarray(0, bytesRead)]);
      let start = 0;
      for (let end = buffer.indexOf(0x0a); end >= 0; end = buffer.indexOf(0x0a, start)) {
        const text = buffer.subarray(start, end);
        let line;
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
