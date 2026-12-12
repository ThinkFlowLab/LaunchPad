import { stop } from '../agent/common.js';
import type { Queryable } from '../db/database.js';
import type { Row, Store } from '../storage/database.js';
import { oldRow } from '../tasks/repo/shape.js';

export async function releaseIdleDrafts(sql: Queryable, repository: string | null, now: number): Promise<void> {
  // An idle draft is editable later, but only an editor or publisher with a live claim occupies a project.
  await sql`UPDATE project_releases SET active=0,lease=NULL,lease_until=0
    WHERE stage='draft' AND active=1 AND (lease IS NULL OR lease_until<=${now})
      ${repository === null ? sql`` : sql`AND repository_id=${repository}`}`;
}

export async function lockReleaseProject(sql: Queryable, repository: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'release-project:' + repository},0))`;
}

export async function readRelease(store: Store, id: string, repository?: string): Promise<Row | undefined> {
  const sql = store.pg.sql;
  const [row] = await sql`SELECT * FROM project_releases WHERE id=${id}
    ${repository === undefined ? sql`` : sql`AND repository_id=${repository}`}`;
  return row ? oldRow(row) : undefined;
}

export const pollableReleaseStages = ['tagging', 'waiting_run', 'running', 'preparing_notes', 'creating_draft', 'publishing'];
const leaseLost = () => stop('release_lease_lost', 'write_unknown', '发布租约已失效，停止写入并等待查证。');

/** Only authoritative release work holds the lease. Evidence writes use it too, so a late worker cannot confirm an effect. */
export async function withReleaseLease<T>(store: Store, row: Row, work: (sql: Queryable) => Promise<T>): Promise<T> {
  return store.pg.transaction(async sql => {
    const [owned] = await sql`SELECT lease_until FROM project_releases WHERE id=${String(row.id)}
      AND revision=${Number(row.revision)} AND lease=${String(row.lease)} FOR UPDATE`;
    if (!owned || Number(owned.lease_until) <= Date.now()) return leaseLost();
    return await work(sql);
  });
}

/** Task observation metadata is fenced by the request or the exact run/attempt it reports. */
export async function patchReleaseMetadata(store: Store, id: string, values: Record<string, unknown>, matches: (data: any, row: Row) => boolean): Promise<boolean> {
  return store.pg.transaction(async sql => {
    const [saved] = await sql`SELECT * FROM project_releases WHERE id=${id} FOR UPDATE`;
    if (!saved || !matches(JSON.parse(String(saved.data)), oldRow(saved))) return false;
    const changed = await sql`UPDATE project_releases SET data=(data::jsonb || ${JSON.stringify(values)}::text::jsonb)::text
      WHERE id=${id} AND revision=${saved.revision} AND lease IS NOT DISTINCT FROM ${saved.lease}`;
    return changed.count > 0;
  });
}

export async function readReleaseEffect(store: Store, id: string): Promise<Row | undefined> {
  const [row] = await store.pg.sql`SELECT * FROM release_effects WHERE id=${id}`;
  return row ? oldRow(row) : undefined;
}

export async function writeReleaseEffect(store: Store, row: Row, id: string, kind: string, hash: string, state: 'inflight' | 'sent', response?: unknown): Promise<void> {
  await withReleaseLease(store, row, async sql => {
    const now = new Date().toISOString();
    const changed = await sql`INSERT INTO release_effects (id,release_id,kind,request_hash,state,response,created_at,updated_at)
      VALUES (${id},${String(row.id)},${kind},${hash},${state},${response === undefined ? null : JSON.stringify(response)},${now},${now})
      ON CONFLICT (id) DO UPDATE SET state=excluded.state,response=excluded.response,updated_at=excluded.updated_at
      WHERE release_effects.request_hash=excluded.request_hash
        AND (excluded.state='sent' OR release_effects.state='pending')`;
    if (!changed.count) stop('release_write_unknown', 'write_unknown', '发布写入已登记，等待查证。');
  });
}

export async function markReleaseEffect(store: Store, row: Row, id: string, state: 'sent' | 'unknown' | 'pending', response?: unknown): Promise<void> {
  await withReleaseLease(store, row, async sql => {
    await sql`UPDATE release_effects SET state=${state},response=${response === undefined ? null : JSON.stringify(response)},updated_at=${new Date().toISOString()}
      WHERE id=${id} AND release_id=${String(row.id)} AND (state<>'sent' OR ${state}='sent')`;
  });
}
