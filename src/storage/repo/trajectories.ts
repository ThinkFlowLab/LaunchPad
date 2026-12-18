import type { Database, Queryable } from '../../db/database.js';

// Every statement on the index of what the control plane keeps on disk (design/postgresql W2 §4.6, migration 0009):
// trajectory files, blobs, their totals per project, and tool result files. src/storage/trajectories.ts and
// tool-results.ts own the files and call these; nothing else writes the four tables. Times come back as ISO text and
// `counts` as an object, as the callers used them on SQLite.

const iso = (value: unknown): string | null => value instanceof Date ? value.toISOString() : value === null || value === undefined ? null : String(value);
const date = (value: string | number | Date | null | undefined): Date | null => value === null || value === undefined ? null : new Date(value);

/** [records, bytes] per record type; `unverified` marks a file sealed with a broken chain. */
export type FileCounts = Record<string, [number, number] | boolean>;
export interface FileEntry {
  id: string; repository_id: string | null; task_id: string | null; run_id: string | null; conversation_id: string | null; turn_id: string | null;
  path: string; owner: string | null; created_at: string; closed_at: string | null; bytes: number | null; records: number | null;
  last_sha256: string | null; counts: FileCounts; expired_at: string | null; deleted_at: string | null;
}
/** The part of an entry that moves its totals: the project, the file's bytes and its counts per type. */
export interface FileTotals { id: string; repository_id: string | null; bytes: number | null; counts: FileCounts; expired_at?: string | null }

function entry(row: Record<string, unknown>): FileEntry {
  return {
    id: String(row.id), repository_id: (row.repository_id as string | null) ?? null, task_id: (row.task_id as string | null) ?? null,
    run_id: (row.run_id as string | null) ?? null, conversation_id: (row.conversation_id as string | null) ?? null, turn_id: (row.turn_id as string | null) ?? null,
    path: String(row.path), owner: (row.owner as string | null) ?? null, created_at: iso(row.created_at)!, closed_at: iso(row.closed_at),
    bytes: row.bytes === null || row.bytes === undefined ? null : Number(row.bytes), records: row.records === null || row.records === undefined ? null : Number(row.records),
    last_sha256: (row.last_sha256 as string | null) ?? null, counts: (row.counts as FileCounts | null) ?? {}, expired_at: iso(row.expired_at), deleted_at: iso(row.deleted_at),
  };
}
const totals = (row: Record<string, unknown>): FileTotals => ({
  id: String(row.id), repository_id: (row.repository_id as string | null) ?? null, bytes: row.bytes === null || row.bytes === undefined ? null : Number(row.bytes),
  counts: (row.counts as FileCounts | null) ?? {}, ...('expired_at' in row ? { expired_at: iso(row.expired_at) } : {}),
});

// ---- trajectory_files ----

export interface NewFile { id: string; repository_id: string | null; task_id: string | null; run_id: string | null; conversation_id: string | null; turn_id: string | null; path: string; owner: string | null; created_at: string }
export interface Closing { closed_at: string; bytes: number; records: number; last_sha256: string | null; counts: FileCounts }

/** The entry of a file just opened; outside any transaction of the caller, since the file exists whatever it decides. */
export async function insertFile(db: Database, file: NewFile): Promise<void> {
  await db.independentSql`INSERT INTO trajectory_files (id, repository_id, task_id, run_id, conversation_id, turn_id, path, owner, created_at)
    VALUES (${file.id}, ${file.repository_id}, ${file.task_id}, ${file.run_id}, ${file.conversation_id}, ${file.turn_id}, ${file.path}, ${file.owner}, ${date(file.created_at)})
    ON CONFLICT (id) DO NOTHING`;
}
/**
 * Records a file's anchor when its writer closes it: true when this closed it (an entry the sealer closed first is left
 * as it is). An entry whose insert never landed is written closed.
 */
export async function closeFile(db: Database, file: NewFile, closing: Closing): Promise<boolean> {
  const rows = await db.independentSql`INSERT INTO trajectory_files (id, repository_id, task_id, run_id, conversation_id, turn_id, path, owner, created_at,
      closed_at, bytes, records, last_sha256, counts)
    VALUES (${file.id}, ${file.repository_id}, ${file.task_id}, ${file.run_id}, ${file.conversation_id}, ${file.turn_id}, ${file.path}, ${file.owner}, ${date(file.created_at)},
      ${date(closing.closed_at)}, ${closing.bytes}, ${closing.records}, ${closing.last_sha256}, ${JSON.stringify(closing.counts)}::text::jsonb)
    ON CONFLICT (id) DO UPDATE SET closed_at = excluded.closed_at, bytes = excluded.bytes, records = excluded.records, last_sha256 = excluded.last_sha256, counts = excluded.counts
      WHERE trajectory_files.closed_at IS NULL
    RETURNING id`;
  return rows.length > 0;
}
/** The sealer's close of a file a stopped process left open; true when this closed it. */
export async function sealFile(db: Database, id: string, closing: Closing): Promise<boolean> {
  return (await db.sql`UPDATE trajectory_files SET closed_at = ${date(closing.closed_at)}, bytes = ${closing.bytes}, records = ${closing.records},
    last_sha256 = ${closing.last_sha256}, counts = ${JSON.stringify(closing.counts)}::text::jsonb WHERE id = ${id} AND closed_at IS NULL`).count > 0;
}
export async function fileEntry(db: Database, id: string): Promise<FileEntry | undefined> {
  const [row] = await db.sql`SELECT * FROM trajectory_files WHERE id = ${id}`;
  return row ? entry(row) : undefined;
}
/** Where a file is and whether retention expired it, for reading a ref. */
export async function fileLocation(db: Database, id: string): Promise<{ path: string; expired_at: string | null } | undefined> {
  const [row] = await db.sql`SELECT path, expired_at FROM trajectory_files WHERE id = ${id}`;
  return row ? { path: String(row.path), expired_at: iso(row.expired_at) } : undefined;
}
/** Whether the file still resolves (it exists and retention has not expired it). */
export async function fileLive(db: Database, id: string): Promise<boolean> {
  return (await db.sql`SELECT 1 FROM trajectory_files WHERE id = ${id} AND expired_at IS NULL`).length > 0;
}
/** Entries no writer closed, oldest first. */
export async function openFiles(db: Database): Promise<FileEntry[]> {
  return (await db.sql`SELECT * FROM trajectory_files WHERE closed_at IS NULL ORDER BY created_at, id`).map(entry);
}
/** A page of entries whose file should be on disk, in id order after `after`. */
export async function liveFilesAfter(db: Database, after: string | null, limit: number): Promise<{ id: string; path: string }[]> {
  const rows = after === null
    ? await db.sql`SELECT id, path FROM trajectory_files WHERE expired_at IS NULL AND deleted_at IS NULL ORDER BY id LIMIT ${limit}`
    : await db.sql`SELECT id, path FROM trajectory_files WHERE id > ${after} AND expired_at IS NULL AND deleted_at IS NULL ORDER BY id LIMIT ${limit}`;
  return rows.map(row => ({ id: String(row.id), path: String(row.path) }));
}
/** Deletes the entries of files that are gone (not expired ones), returning what they counted. */
export async function deleteMissingFiles(db: Database, ids: readonly string[]): Promise<FileTotals[]> {
  if (!ids.length) return [];
  return (await db.sql`DELETE FROM trajectory_files WHERE id = ANY(${ids}) AND expired_at IS NULL AND deleted_at IS NULL
    RETURNING id, repository_id, bytes, counts`).map(totals);
}
/** Marks closed files expired; returns those this marked, with what they counted. */
export async function expireFiles(db: Database, ids: readonly string[], at: string): Promise<FileTotals[]> {
  if (!ids.length) return [];
  return (await db.sql`UPDATE trajectory_files SET expired_at = ${date(at)} WHERE id = ANY(${ids}) AND expired_at IS NULL AND closed_at IS NOT NULL
    RETURNING id, repository_id, bytes, counts`).map(totals);
}
export async function markFileDeleted(db: Database, id: string, at: string): Promise<void> {
  await db.sql`UPDATE trajectory_files SET deleted_at = ${date(at)} WHERE id = ${id}`;
}
/** Expired entries whose file is still to be removed, oldest expiry first. */
export async function filesToRemove(db: Database, limit: number): Promise<{ id: string; path: string }[]> {
  return (await db.sql`SELECT id, path FROM trajectory_files WHERE expired_at IS NOT NULL AND deleted_at IS NULL ORDER BY expired_at LIMIT ${limit}`)
    .map(row => ({ id: String(row.id), path: String(row.path) }));
}
/** A project's closed task and dispatch files closed before `before`, after (closed_at, id) `after`, oldest first. */
export async function expiringFiles(db: Database, repositoryId: string, before: string, after: [string, string] | null, limit: number): Promise<FileEntry[]> {
  const rows = after === null
    ? await db.sql`SELECT * FROM trajectory_files WHERE repository_id = ${repositoryId} AND expired_at IS NULL AND closed_at IS NOT NULL AND conversation_id IS NULL
        AND closed_at < ${date(before)} ORDER BY closed_at, id LIMIT ${limit}`
    : await db.sql`SELECT * FROM trajectory_files WHERE repository_id = ${repositoryId} AND expired_at IS NULL AND closed_at IS NOT NULL AND conversation_id IS NULL
        AND closed_at < ${date(before)} AND (closed_at, id) > (${date(after[0])}, ${after[1]}) ORDER BY closed_at, id LIMIT ${limit}`;
  return rows.map(entry);
}
/** Deletes the entries of a project or a conversation, returning them. */
export async function deleteFilesOf(db: Database, column: 'repository_id' | 'conversation_id', value: string): Promise<(FileTotals & { conversation_id: string | null; path: string })[]> {
  return (await db.sql`DELETE FROM trajectory_files WHERE ${db.sql(column)} = ${value} RETURNING id, repository_id, conversation_id, path, bytes, counts, expired_at`)
    .map(row => ({ ...totals(row), conversation_id: (row.conversation_id as string | null) ?? null, path: String(row.path) }));
}
/** Which of `conversations` still have entries. */
export async function conversationsWithFiles(db: Database, conversations: readonly string[]): Promise<Set<string>> {
  if (!conversations.length) return new Set();
  return new Set((await db.sql`SELECT DISTINCT conversation_id FROM trajectory_files WHERE conversation_id = ANY(${conversations})`).map(row => String(row.conversation_id)));
}
/**
 * Removes the entries of a conversation's turns `turns` (the messages a history clean erased) that no ledger row of the
 * conversation names any more. A file a request still points at stays with its bytes: a writer that committed its
 * reference after the rows were erased must not lose the file under it.
 */
export async function deleteTurnFilesOf(db: Database, conversation: string, turns: readonly string[]): Promise<(FileTotals & { conversation_id: string | null; path: string })[]> {
  return (await db.sql`DELETE FROM trajectory_files f WHERE f.conversation_id = ${conversation} AND f.turn_id = ANY(${turns}::text[])
      AND NOT EXISTS (SELECT 1 FROM model_requests r WHERE r.conversation_id = ${conversation}
        AND (split_part(r.request_ref, ':', 1) = f.id OR split_part(r.response_ref, ':', 1) = f.id))
    RETURNING id, repository_id, conversation_id, path, bytes, counts, expired_at`)
    .map(row => ({ ...totals(row), conversation_id: (row.conversation_id as string | null) ?? null, path: String(row.path) }));
}

// ---- trajectory_blobs ----

/** Serializes file creation and unlink for one content hash across projects and processes. */
export async function lockBlob(sql: Queryable, hash: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'trajectory-blob:' + hash}, 0))`;
}

export async function insertBlob(sql: Queryable, repositoryId: string, hash: string, bytes: number): Promise<boolean> {
  const rows = await sql`INSERT INTO trajectory_blobs (repository_id, sha256, bytes)
    VALUES (${repositoryId}, ${hash}, ${bytes}) ON CONFLICT DO NOTHING RETURNING sha256`;
  return rows.length > 0;
}
export async function blobHeld(db: Database, repositoryId: string, sha256: string): Promise<boolean> {
  return (await db.sql`SELECT 1 FROM trajectory_blobs WHERE repository_id = ${repositoryId} AND sha256 = ${sha256}`).length > 0;
}
/** Removes the project's references first. Check each returned hash again under its file lock before unlinking. */
export async function deleteProjectBlobs(db: Database, repositoryId: string): Promise<string[]> {
  return (await db.sql`DELETE FROM trajectory_blobs WHERE repository_id = ${repositoryId} RETURNING sha256`).map(row => String(row.sha256));
}
export async function removeUnheldBlob(db: Database, hash: string, unlink: () => void): Promise<void> {
  await db.transaction(async sql => {
    await lockBlob(sql, hash);
    if (!(await sql`SELECT 1 FROM trajectory_blobs WHERE sha256 = ${hash} LIMIT 1`).length) unlink();
  });
}

// ---- trajectory_usage ----

export interface UsageRow { repository_id: string; kind: string; count: number; bytes: number }
/**
 * Adds a batch of totals, once: a batch whose id was applied before (an earlier attempt that committed without its answer
 * arriving) is skipped. False when it was.
 */
export async function addUsage(db: Database, batch: string, rows: readonly UsageRow[]): Promise<boolean> {
  return db.outside(() => db.transaction(async sql => {
    if (!(await sql`INSERT INTO trajectory_usage_batches (id) VALUES (${batch}) ON CONFLICT DO NOTHING RETURNING id`).length) return false;
    if (rows.length) await sql`INSERT INTO trajectory_usage (repository_id, kind, count, bytes)
      SELECT * FROM unnest(${rows.map(row => row.repository_id)}::text[], ${rows.map(row => row.kind)}::text[], ${rows.map(row => row.count)}::bigint[], ${rows.map(row => row.bytes)}::bigint[])
      ON CONFLICT (repository_id, kind) DO UPDATE SET count = trajectory_usage.count + excluded.count, bytes = trajectory_usage.bytes + excluded.bytes`;
    await sql`DELETE FROM trajectory_usage_batches WHERE applied_at < now() - interval '1 day'`;
    return true;
  }));
}
export async function usageRows(db: Database): Promise<UsageRow[]> {
  return (await db.sql`SELECT repository_id, kind, count, bytes FROM trajectory_usage ORDER BY repository_id, kind`)
    .map(row => ({ repository_id: String(row.repository_id), kind: String(row.kind), count: Number(row.count), bytes: Number(row.bytes) }));
}
export async function deleteUsage(db: Database, repositoryId: string): Promise<void> {
  await db.sql`DELETE FROM trajectory_usage WHERE repository_id = ${repositoryId}`;
}

// ---- tool_result_files ----

export interface ResultRow { file: string; owner: string; source: string; bytes: number; created_at: string; expires_at: string }
const result = (row: Record<string, unknown>): ResultRow => ({ file: String(row.file), owner: String(row.owner), source: String(row.source), bytes: Number(row.bytes),
  created_at: iso(row.created_at)!, expires_at: iso(row.expires_at)! });

/** The unexpired result `owner` saved for `source`, if any. */
export async function currentResult(db: Database, owner: string, source: string, now = new Date()): Promise<ResultRow | undefined> {
  const [row] = await db.sql`SELECT * FROM tool_result_files WHERE owner = ${owner} AND source = ${source} AND expires_at > ${now}`;
  return row ? result(row) : undefined;
}
/**
 * Registers a saved result. An expired row of the same source gives its source up first; when another save of the same
 * source registered first, returns that one's row instead (the caller removes its own file).
 */
export async function registerResult(db: Database, row: Omit<ResultRow, 'source'> & { source: string; repository_id: string | null; task_id: string | null; conversation_id: string | null }):
  Promise<{ inserted: boolean; row: ResultRow | undefined }> {
  return db.outside(() => db.transaction(async sql => {
    await sql`UPDATE tool_result_files SET source = 'expired:' || file WHERE owner = ${row.owner} AND source = ${row.source} AND expires_at <= ${date(row.created_at)}`;
    const inserted = await sql`INSERT INTO tool_result_files (file, owner, source, repository_id, task_id, conversation_id, bytes, created_at, expires_at)
      VALUES (${row.file}, ${row.owner}, ${row.source}, ${row.repository_id}, ${row.task_id}, ${row.conversation_id}, ${row.bytes}, ${date(row.created_at)}, ${date(row.expires_at)})
      ON CONFLICT DO NOTHING RETURNING *`;
    if (inserted.length) return { inserted: true, row: result(inserted[0]!) };
    const [existing] = await sql`SELECT * FROM tool_result_files WHERE owner = ${row.owner} AND source = ${row.source}`;
    return { inserted: false, row: existing ? result(existing) : undefined };
  }));
}
/** The owner's ten newest unexpired results. */
export async function recentResults(db: Database, owner: string, now = new Date()): Promise<ResultRow[]> {
  return (await db.sql`SELECT * FROM tool_result_files WHERE owner = ${owner} AND expires_at > ${now} ORDER BY created_at DESC LIMIT 10`).map(result);
}
export async function resultOf(db: Database, owner: string, file: string): Promise<ResultRow | undefined> {
  const [row] = await db.sql`SELECT * FROM tool_result_files WHERE file = ${file} AND owner = ${owner}`;
  return row ? result(row) : undefined;
}
/** The names of the owner's unexpired results. */
export async function activeResults(db: Database, owner: string, now = new Date()): Promise<string[]> {
  return (await db.sql`SELECT file FROM tool_result_files WHERE owner = ${owner} AND expires_at > ${now}`).map(row => String(row.file));
}
/** Results expired by `now` (their files go), after deleting the rows expired before `forgetBefore`. */
export async function expiredResults(db: Database, now: Date, forgetBefore: Date): Promise<{ file: string; owner: string }[]> {
  const rows = await db.sql`SELECT file, owner FROM tool_result_files WHERE expires_at <= ${now}`;
  await db.sql`DELETE FROM tool_result_files WHERE expires_at < ${forgetBefore}`;
  return rows.map(row => ({ file: String(row.file), owner: String(row.owner) }));
}
/** Deletes the results of a project or conversation, returning their files; and which of their owners still hold any. */
export async function deleteResultsOf(db: Database, column: 'repository_id' | 'conversation_id', value: string): Promise<{ removed: { file: string; owner: string }[]; held: Set<string> }> {
  return db.transaction(async sql => {
    const removed = (await sql`DELETE FROM tool_result_files WHERE ${sql(column)} = ${value} RETURNING file, owner`).map(row => ({ file: String(row.file), owner: String(row.owner) }));
    const owners = [...new Set(removed.map(row => row.owner))];
    const held = new Set(owners.length ? (await sql`SELECT DISTINCT owner FROM tool_result_files WHERE owner = ANY(${owners})`).map(row => String(row.owner)) : []);
    return { removed, held };
  });
}
export async function deleteOwnerResults(db: Database, owner: string): Promise<void> {
  await db.sql`DELETE FROM tool_result_files WHERE owner = ${owner}`;
}
/** Deletes the results a conversation registered before a cutoff, returning their files. */
export async function deleteResultsBefore(db: Database, conversation: string, before: Date): Promise<{ file: string; owner: string }[]> {
  return (await db.sql`DELETE FROM tool_result_files WHERE conversation_id = ${conversation} AND created_at < ${before} RETURNING file, owner`)
    .map(row => ({ file: String(row.file), owner: String(row.owner) }));
}
