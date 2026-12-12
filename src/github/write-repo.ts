import type { Queryable } from '../db/database.js';
import type { Store } from '../storage/database.js';
import { randomId } from '../core/security.js';

interface Request {
  scope: string;
  key: string;
  repository: string;
  actor: string;
  method: string;
  path: string;
  marker: string;
  digest: string;
}

type Claim = { frozen: true } | {
  frozen: false;
  id: string;
  method: string;
  path: string;
  request_digest: string;
  marker: string;
  state: string;
  status: number | null;
  response: string | null;
};

async function selectedClaim(sql: Queryable, scope: string, key: string): Promise<Claim | undefined> {
  const [row] = await sql<Claim[]>`SELECT c.frozen,w.id,w.method,w.path,w.request_digest,w.marker,w.state,w.status,w.response
    FROM github_write_claims c LEFT JOIN github_writes w ON w.id=c.write_id WHERE c.scope=${scope} AND c.key=${key}`;
  return row;
}

export const priorWriteClaim = (store: Store, scope: string, key: string) => selectedClaim(store.pg.sql, scope, key);

export async function recordWrite(store: Store, request: Request, state: 'failed' | 'refused', error: string): Promise<void> {
  const time = new Date().toISOString();
  await store.pg.sql`INSERT INTO github_writes (id,scope,key,repository_id,actor,method,path,request_digest,state,error,created_at,updated_at,marker)
    VALUES (${randomId()},${request.scope},${request.key},${request.repository},${request.actor},${request.method},${request.path},${request.digest},
      ${state},${error},${time},${time},${request.marker})`;
}

/** Reserve one key. The owner calls GitHub only after this transaction commits. */
export async function claimWrite(store: Store, request: Request): Promise<{ id: string } | { previous: Claim }> {
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'github-write:' + JSON.stringify([request.scope, request.key])},0))`;
    const previous = await selectedClaim(sql, request.scope, request.key);
    if (previous) return { previous };
    const time = new Date().toISOString(), id = randomId();
    await sql`INSERT INTO github_writes (id,scope,key,repository_id,actor,method,path,request_digest,state,created_at,updated_at,marker)
      VALUES (${id},${request.scope},${request.key},${request.repository},${request.actor},${request.method},${request.path},
        ${request.digest},'inflight',${time},${time},${request.marker})`;
    await sql`INSERT INTO github_write_claims (scope,key,write_id) VALUES (${request.scope},${request.key},${id})`;
    return { id };
  });
}

/** The caller saves the receipt and any local PR projection in the same transaction. */
export async function confirmWrite(store: Store, id: string, status: number, url: string | null, response: unknown): Promise<boolean> {
  return (await store.pg.sql`UPDATE github_writes SET state='sent',status=${status},html_url=${url},
    response=${JSON.stringify(response)},updated_at=${new Date().toISOString()} WHERE id=${id} AND state IN ('inflight','unknown')`).count > 0;
}

export async function finishUnconfirmedWrite(store: Store, id: string, state: 'refused' | 'failed' | 'unknown', status: number | null, error: string): Promise<void> {
  await store.pg.transaction(async sql => {
    const changed = await sql`UPDATE github_writes SET state=${state},status=${status},error=${error},
      updated_at=${new Date().toISOString()} WHERE id=${id} AND state='inflight'`;
    if (changed.count && state !== 'unknown') await sql`DELETE FROM github_write_claims WHERE write_id=${id}`;
  });
}

export async function writesForScope(store: Store, scope: string, all = false) {
  const sql = store.pg.sql;
  return await sql`SELECT key,method,path,state,status,html_url FROM github_writes WHERE scope=${scope}
    ${all ? sql`` : sql`AND state IN ('sent','inflight','unknown')`} ORDER BY seq`;
}
