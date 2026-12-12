import type { DatabaseSync } from 'node:sqlite';
import type { ImportStep, ImportedTable } from './control.js';
import { importTime } from './convert.js';

// Accounts, their webhook entries and actors (W1 §4.1), and the registered projects with their tenants (§4.2). Sealed credentials and
// secrets move unchanged: their scopes hold only the ids, which stay.

type SourceRow = Record<string, unknown>;
const numericId = (value: unknown) => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);

/** Why an account row does not import, or null when it does. */
function accountSkipReason(row: SourceRow): string | null {
  return !importTime(row.created_at) ? `created_at is not a time: ${JSON.stringify(row.created_at)}`
    : row.app_id !== null && !numericId(row.app_id) ? `app_id is not a GitHub App id: ${JSON.stringify(row.app_id)}`
    : row.type === 'github_app' && row.app_id === null ? 'a GitHub App without an app_id' : null;
}
/** The ids of the accounts the import writes, for the steps whose rows reference them. */
export const importedAccounts = (source: DatabaseSync): Set<string> =>
  new Set((source.prepare('SELECT * FROM accounts').all() as SourceRow[]).filter(row => !accountSkipReason(row)).map(row => String(row.id)));

export const accountsImport: ImportStep = {
  name: 'accounts',
  read(source: DatabaseSync): ImportedTable[] {
    const accounts = source.prepare('SELECT * FROM accounts ORDER BY created_at, id').all() as SourceRow[];
    const imported = new Map<string, Date>(), accountRows: Record<string, unknown>[] = [], accountSkips: ImportedTable['skipped'] = [];
    for (const row of accounts) {
      const id = String(row.id), created = importTime(row.created_at), reason = accountSkipReason(row);
      if (reason) { accountSkips.push({ row: id, reason }); continue; }
      imported.set(id, created!);
      accountRows.push({ id, name: row.name, type: row.type, app_id: row.app_id, credentials: row.credentials, credentials_revision: 1, created_at: created,
        scope_owner_id: row.scope_owner_id ?? null, created_by: row.created_by ?? null });
    }
    const orphan = (row: SourceRow) => `account ${JSON.stringify(row.account_id)} was not imported`;

    // PostgreSQL has no rowid: an entry's place among its account's entries becomes milliseconds after the account's
    // creation, so the first one (the App's webhook) stays first.
    const endpoints = source.prepare('SELECT rowid AS position, * FROM endpoints ORDER BY account_id, rowid').all() as SourceRow[];
    const endpointRows: Record<string, unknown>[] = [], endpointSkips: ImportedTable['skipped'] = [], places = new Map<string, number>();
    for (const row of endpoints) {
      const account = String(row.account_id), created = imported.get(account);
      if (!created) { endpointSkips.push({ row: String(row.id), reason: orphan(row) }); continue; }
      const place = places.get(account) ?? 0; places.set(account, place + 1);
      endpointRows.push({ id: row.id, account_id: account, secret: row.secret, created_at: new Date(created.getTime() + place) });
    }

    const actors = source.prepare('SELECT * FROM github_actors ORDER BY account_id').all() as SourceRow[];
    const actorRows: Record<string, unknown>[] = [], actorSkips: ImportedTable['skipped'] = [];
    for (const row of actors) {
      const updated = importTime(row.updated_at);
      if (!imported.has(String(row.account_id))) actorSkips.push({ row: String(row.account_id), reason: orphan(row) });
      else if (!updated) actorSkips.push({ row: String(row.account_id), reason: `updated_at is not a time: ${JSON.stringify(row.updated_at)}` });
      else actorRows.push({ account_id: row.account_id, actor_id: row.actor_id, login: row.login, updated_at: updated });
    }

    // Tenants (GitHub owners with a numeric id) before the projects that reference them (§4.2, §4.5).
    const tenants = source.prepare('SELECT * FROM tenants ORDER BY id').all() as SourceRow[];
    const tenantRows: Record<string, unknown>[] = [], tenantSkips: ImportedTable['skipped'] = [], tenantIds = new Set<string>();
    for (const row of tenants) {
      if (row.github_host !== 'github.com' || !numericId(row.github_account_id) || row.id !== `github.com:${row.github_account_id}`) {
        tenantSkips.push({ row: String(row.id), reason: `not a github.com account tenant: ${JSON.stringify([row.github_host, row.github_account_id])}` });
        continue;
      }
      tenantIds.add(String(row.id));
      tenantRows.push({ id: row.id, github_host: row.github_host, github_account_id: row.github_account_id, display_name: row.display_name });
    }

    // A project's tenant is the one its identity projection gave it, which is its owner's.
    const repositories = source.prepare('SELECT r.*, p.tenant_id FROM repositories r LEFT JOIN identity_projects p ON p.project_id = r.id ORDER BY r.id').all() as SourceRow[];
    const repositoryRows: Record<string, unknown>[] = [], repositorySkips: ImportedTable['skipped'] = [];
    for (const row of repositories) {
      const tenant = String(row.tenant_id ?? `github.com:${row.owner_id}`);
      if (!imported.has(String(row.account_id))) repositorySkips.push({ row: String(row.id), reason: orphan(row) });
      else repositoryRows.push({ id: row.id, full_name: row.full_name, owner_id: row.owner_id, account_id: row.account_id, tenant_id: tenantIds.has(tenant) ? tenant : null });
    }
    return [
      { table: 'accounts', key: ['id'], sourceRows: accounts.length, rows: accountRows, skipped: accountSkips },
      { table: 'endpoints', key: ['id'], sourceRows: endpoints.length, rows: endpointRows, skipped: endpointSkips },
      { table: 'github_actors', key: ['account_id'], sourceRows: actors.length, rows: actorRows, skipped: actorSkips },
      { table: 'tenants', key: ['id'], sourceRows: tenants.length, rows: tenantRows, skipped: tenantSkips },
      { table: 'repositories', key: ['id'], sourceRows: repositories.length, rows: repositoryRows, skipped: repositorySkips },
    ];
  },
};
