import type { Store, Row } from '../storage/database.js';
import { fail, fields, type Json } from '../core/security.js';
import { type Actor, superAdmin } from './auth.js';
import { covers, isCeiling, type Ceiling } from '../projects/ceiling.js';
import { oldShape } from '../db/old-sql.js';
import type { Queryable } from '../db/database.js';

// Trusted organizations (#848): a GitHub owner (organization or personal account) whose repository administrators start
// their own repositories. Only super administrators trust or untrust one; trust only decides who may start a repository
// later, so revoking it leaves projects already started as they are. Optional defaults apply to repositories started under
// it: a deployment-shared model, authorized to each such project, and the capability ceiling they start with (#850).

// PostgreSQL holds the trusts (design/postgresql, W1 §4.3), read in the old row shape with `development_enabled` computed
// for readers from before the capability ceiling.
const trustColumns = (sql: Queryable) => sql`owner_id, owner_login, trusted_by, trusted_at, model_id,
  capability_ceiling IN ('develop', 'merge') AS development_enabled, capability_ceiling, updated_at`;

/** The ceiling repositories started under a trusted organization get. */
export const trustCeiling = (row: Row): Ceiling => isCeiling(row.capability_ceiling) ? row.capability_ceiling : row.development_enabled ? 'merge' : 'issue';
/** The level a start or a trust asks for: capability_ceiling, or the former development_enabled (on: merge, off: issue, #1540). */
export function requestedCeiling(input: { capability_ceiling?: unknown; development_enabled?: unknown }): Ceiling | undefined {
  if (input.capability_ceiling !== undefined && (!isCeiling(input.capability_ceiling) || input.development_enabled !== undefined)) fail(400, 'invalid_capability_ceiling', 'capability_ceiling');
  if (input.development_enabled !== undefined && typeof input.development_enabled !== 'boolean') fail(400, 'invalid_field', 'development_enabled');
  return input.capability_ceiling !== undefined ? input.capability_ceiling as Ceiling : input.development_enabled === undefined ? undefined : input.development_enabled ? 'merge' : 'issue';
}
/** The trust of a GitHub owner in its old SQLite shape, read on the caller's transaction when there is one. */
export async function trustedOrganization(store: Store, owner: string): Promise<Row | undefined> {
  const sql = store.pg.sql;
  return oldShape(await sql`SELECT ${trustColumns(sql)} FROM trusted_organizations WHERE owner_id = ${owner}`)[0] as Row | undefined;
}
// A GitHub owner the deployment knows from an installation, with its login as GitHub last reported it.
async function knownOwner(store: Store, owner: string): Promise<Row | undefined> {
  return (await store.pg.sql`SELECT owner_id, max(owner_login COLLATE "C") AS owner_login FROM installed_repositories WHERE owner_id = ${owner} GROUP BY owner_id`)[0] as Row | undefined;
}
// A default model must be one any project may be given: a deployment-shared model.
async function sharedModel(store: Store, value: unknown): Promise<string | null> {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !(await store.pg.sql`SELECT 1 FROM models WHERE id = ${value} AND repository_id IS NULL`).length) return fail(400, 'model_not_shared', 'model_id');
  return value;
}
/** Trusts an owner, or changes its defaults. */
export async function trustOrganization(store: Store, actor: string, owner: string, input: { model_id?: unknown; capability_ceiling?: unknown; development_enabled?: unknown }): Promise<Row> {
  const known = await knownOwner(store, owner);
  if (!known) return fail(404, 'organization_not_found');
  // Without a choice the default is issue: started projects review and write Issues, as starting always did.
  const level = requestedCeiling(input) ?? 'issue';
  const model = await sharedModel(store, input.model_id);
  const inserted = await store.pg.transaction(async sql => {
    const rows = await sql`INSERT INTO trusted_organizations (owner_id, owner_login, trusted_by, trusted_at, model_id, capability_ceiling, updated_at)
      VALUES (${owner}, ${String(known.owner_login || owner)}, ${actor}, now(), ${model}, ${level}, now())
      ON CONFLICT (owner_id) DO UPDATE SET owner_login = excluded.owner_login, model_id = excluded.model_id,
        capability_ceiling = excluded.capability_ceiling, updated_at = clock_timestamp() RETURNING (xmax = 0) AS inserted`;
    return Boolean(rows[0]?.inserted);
  });
  store.audit(actor, inserted ? 'organization.trusted' : 'organization.trust_updated', owner);
  return (await trustedOrganization(store, owner))!;
}
/** The shared models trusts name, by id: one read for any number of trusts. */
async function sharedModels(store: Store, rows: Row[]): Promise<Map<string, Row>> {
  const ids = [...new Set(rows.map(row => row.model_id).filter(Boolean).map(String))];
  return new Map(ids.length ? (await store.pg.sql`SELECT id, model_name FROM models WHERE id = ANY(${ids}::text[]) AND repository_id IS NULL`)
    .map(row => [String(row.id), row as Row]) : []);
}
function view(store: Store, row: Row, models: Map<string, Row>): Json {
  const model = row.model_id ? models.get(String(row.model_id)) : null;
  return { owner_id: row.owner_id, owner_login: row.owner_login, trusted_at: row.trusted_at, updated_at: row.updated_at,
    trusted_by: store.directory.identities(String(row.trusted_by)).find(i => i.provider === 'github' && i.status !== 'revoked')?.display_name
      || store.directory.user(String(row.trusted_by))?.username || null,
    // A default model deleted or no longer shared since reads as none: later starts go without one.
    model: model ? { id: model.id, name: model.model_name } : null, capability_ceiling: trustCeiling(row), development_enabled: covers(trustCeiling(row), 'develop') };
}
/** GET, PUT and DELETE /api/trusted-organizations[/<owner id>], for super administrators only. */
export async function trustedOrganizationsApi(store: Store, user: Actor, method: string, path: string, input: Json): Promise<Json | undefined> {
  if (path !== '/api/trusted-organizations' && !path.startsWith('/api/trusted-organizations/')) return undefined;
  superAdmin(user);
  if (path === '/api/trusted-organizations' && method === 'GET') {
    // Code-unit order, as SQLite sorted them.
    const sql = store.pg.sql;
    const [trusted, candidates] = await Promise.all([
      sql`SELECT ${trustColumns(sql)} FROM trusted_organizations ORDER BY lower(owner_login) COLLATE "C", owner_id COLLATE "C"`.then(oldShape),
      // Owners that installed the App and are not trusted yet, for the 「添加」 choice.
      sql`SELECT owner_id, max(owner_login COLLATE "C") AS owner_login, count(DISTINCT repository_id)::int AS repositories FROM installed_repositories
        WHERE installed AND owner_id NOT IN (SELECT owner_id FROM trusted_organizations) GROUP BY owner_id
        ORDER BY lower(max(owner_login COLLATE "C")) COLLATE "C", owner_id COLLATE "C"`,
    ]);
    const models = await sharedModels(store, trusted as Row[]);
    return { organizations: trusted.map(row => view(store, row as Row, models)), candidates: candidates.map(row => ({ owner_id: row.owner_id, owner_login: row.owner_login, repositories: row.repositories })) };
  }
  const owner = /^\/api\/trusted-organizations\/([1-9]\d*)$/.exec(path)?.[1];
  if (!owner) return fail(404, 'not_found');
  if (method === 'PUT') {
    fields(input, ['model_id', 'capability_ceiling', 'development_enabled']);
    const row = await trustOrganization(store, user.id, owner, input);
    return { organization: view(store, row, await sharedModels(store, [row])) };
  }
  if (method === 'DELETE') {
    fields(input, []);
    await store.pg.transaction(async sql => {
      if (!(await sql`DELETE FROM trusted_organizations WHERE owner_id = ${owner} RETURNING 1`).length) return fail(404, 'organization_not_trusted');
    });
    // Only later starts change: projects already started under the trust keep running.
    store.audit(user.id, 'organization.untrusted', owner);
    return { owner_id: owner, trusted: false };
  }
  return fail(404, 'not_found');
}
