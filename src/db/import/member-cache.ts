import type { DatabaseSync } from 'node:sqlite';
import type { ImportStep, ImportedTable } from './control.js';
import { importBool, importOptionalTime, notTime } from './convert.js';

// The GitHub member caches (W1 §4.6, §5), with their dirty counts as they are: a change heard of before the downtime is
// still checked after it. A retry wait of 0 (none) becomes NULL.

type SourceRow = Record<string, unknown>;
type Skips = ImportedTable['skipped'];

/** The cache's times, or the column that is not one. */
function times(row: SourceRow): { synced_at: Date | null; checked_at: Date | null; next_retry_at: Date | null } | string {
  const out: Record<string, Date | null> = {};
  for (const column of ['synced_at', 'checked_at']) {
    const time = importOptionalTime(row[column]);
    if (!time) return notTime(column, row[column]);
    out[column] = time.value;
  }
  const retry = Number(row.next_retry_at ?? 0) === 0 ? { value: null } : importOptionalTime(row.next_retry_at);
  if (!retry) return notTime('next_retry_at', row.next_retry_at);
  return { synced_at: out.synced_at!, checked_at: out.checked_at!, next_retry_at: retry.value };
}

export const memberCacheImport: ImportStep = {
  name: 'member-cache',
  read(source: DatabaseSync): ImportedTable[] {
    const all = (query: string) => source.prepare(query).all() as SourceRow[];

    const installations = all('SELECT * FROM github_installation_member_cache ORDER BY installation_ref');
    const installationRows: Record<string, unknown>[] = [], installationSkips: Skips = [];
    for (const row of installations) {
      const at = times(row);
      if (typeof at === 'string') { installationSkips.push({ row: String(row.installation_ref), reason: at }); continue; }
      installationRows.push({ installation_ref: row.installation_ref, target_id: row.target_id, target_type: row.target_type,
        repository_selection: row.repository_selection, installation_revision: Number(row.installation_revision ?? 0),
        owners_etag: row.owners_etag ?? null, owners_uncertain: row.owners_uncertain ?? null, ...at,
        dirty: Number(row.dirty ?? 1), failures: Number(row.failures ?? 0), last_error: row.last_error ?? null });
    }

    const owners = all('SELECT * FROM github_installation_owners ORDER BY installation_ref, github_user_id');
    const ownerRows = owners.map(row => ({ installation_ref: row.installation_ref, github_user_id: row.github_user_id, login: row.login }));

    const repositories = all('SELECT * FROM github_repository_member_cache ORDER BY installation_ref, repository_id');
    const repositoryRows: Record<string, unknown>[] = [], repositorySkips: Skips = [];
    for (const row of repositories) {
      const key = `${row.installation_ref}:${row.repository_id}`, at = times(row), mode = row.sync_mode ?? 'collaborators';
      if (!['full', 'admin'].includes(String(row.tier))) { repositorySkips.push({ row: key, reason: `unknown tier ${JSON.stringify(row.tier)}` }); continue; }
      if (!['collaborators', 'assignees', 'degraded_metadata'].includes(String(mode))) { repositorySkips.push({ row: key, reason: `unknown sync mode ${JSON.stringify(mode)}` }); continue; }
      if (typeof at === 'string') { repositorySkips.push({ row: key, reason: at }); continue; }
      repositoryRows.push({ installation_ref: row.installation_ref, repository_id: row.repository_id, owner_id: row.owner_id, full_name: row.full_name,
        tier: row.tier, in_installation: importBool(row.in_installation ?? 1), private: importBool(row.private ?? 1), sync_mode: mode,
        etag: row.etag ?? null, assignees_etag: row.assignees_etag ?? null, ...at, dirty: Number(row.dirty ?? 1),
        failures: Number(row.failures ?? 0), last_error: row.last_error ?? null });
    }

    const collaborators = all('SELECT * FROM github_repository_collaborators ORDER BY installation_ref, repository_id, github_user_id');
    const collaboratorRows: Record<string, unknown>[] = [], collaboratorSkips: Skips = [];
    for (const row of collaborators) {
      const source = row.source ?? 'collaborators';
      if (!['collaborators', 'permission', 'none'].includes(String(source))) {
        collaboratorSkips.push({ row: `${row.installation_ref}:${row.repository_id}:${row.github_user_id}`, reason: `unknown source ${JSON.stringify(source)}` });
        continue;
      }
      collaboratorRows.push({ installation_ref: row.installation_ref, repository_id: row.repository_id, github_user_id: row.github_user_id,
        login: row.login, role: row.role, role_etag: row.role_etag ?? null, source });
    }

    const assignees = all('SELECT * FROM github_repository_assignees ORDER BY installation_ref, repository_id, github_user_id');
    const assigneeRows = assignees.map(row => ({ installation_ref: row.installation_ref, repository_id: row.repository_id,
      github_user_id: row.github_user_id, login: row.login }));

    return [
      { table: 'github_installation_member_cache', key: ['installation_ref'], sourceRows: installations.length, rows: installationRows, skipped: installationSkips },
      { table: 'github_installation_owners', key: ['installation_ref', 'github_user_id'], sourceRows: owners.length, rows: ownerRows, skipped: [] },
      { table: 'github_repository_member_cache', key: ['installation_ref', 'repository_id'], sourceRows: repositories.length, rows: repositoryRows, skipped: repositorySkips },
      { table: 'github_repository_collaborators', key: ['installation_ref', 'repository_id', 'github_user_id'], sourceRows: collaborators.length,
        rows: collaboratorRows, skipped: collaboratorSkips },
      { table: 'github_repository_assignees', key: ['installation_ref', 'repository_id', 'github_user_id'], sourceRows: assignees.length,
        rows: assigneeRows, skipped: [] },
    ];
  },
};
