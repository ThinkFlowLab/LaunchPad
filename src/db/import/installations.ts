import type { DatabaseSync } from 'node:sqlite';
import type { ImportStep, ImportedTable } from './control.js';
import { importBool, importJson, importOptionalTime, importTime, notJson, notTime } from './convert.js';
import { importedAccounts } from './accounts.js';

// The installation archive, the repositories each account sees and the trusted organizations (W1 §4.3, §5). The sync
// queue and its last outcome merge into `account_syncs`; the hidden flag becomes one `repository_visibility` row per
// repository; setup states, receipts and sync attempts are not moved (setup states expire during the downtime).

type SourceRow = Record<string, unknown>;
type Skips = ImportedTable['skipped'];
const json = importJson, bool = importBool, optionalTime = importOptionalTime;
const ceilings = ['read', 'comment', 'issue', 'develop', 'merge'];

export const installationsImport: ImportStep = {
  name: 'installations',
  // Trusted organizations' ceilings must already be on the ladder of #1540; the last SQLite version moved them.
  requires: ['migration:1540:capability-ceiling-ladder'],
  read(source: DatabaseSync): ImportedTable[] {
    const accounts = importedAccounts(source), orphan = (row: SourceRow) => `account ${JSON.stringify(row.account_id)} was not imported`;

    const installations = source.prepare('SELECT * FROM github_installations ORDER BY ref').all() as SourceRow[];
    const installationRows: Record<string, unknown>[] = [], installationSkips: Skips = [], refs = new Set<string>();
    for (const row of installations) {
      const permissions = json(row.permissions), events = json(row.events), updated = importTime(row.updated_at), success = optionalTime(row.last_success_at);
      const reason = !permissions || typeof permissions.value !== 'object' || permissions.value === null || Array.isArray(permissions.value) ? notJson('permissions')
        : !events || !Array.isArray(events.value) ? notJson('events')
        : !updated ? notTime('updated_at', row.updated_at) : !success ? notTime('last_success_at', row.last_success_at)
        : !['active', 'pending_sync', 'suspended', 'deleted'].includes(String(row.status)) ? `unknown status ${JSON.stringify(row.status)}`
        : !['pending', 'stale', 'error', 'complete'].includes(String(row.completeness)) ? `unknown completeness ${JSON.stringify(row.completeness)}`
        : row.repository_selection !== null && !['all', 'selected'].includes(String(row.repository_selection)) ? `unknown repository_selection ${JSON.stringify(row.repository_selection)}` : null;
      if (reason) { installationSkips.push({ row: String(row.ref), reason }); continue; }
      refs.add(String(row.ref));
      installationRows.push({ ref: row.ref, github_host: row.github_host, app_id: row.app_id, installation_id: row.installation_id, account_id: row.account_id,
        target_id: row.target_id, target_type: row.target_type, target_login: row.target_login, repository_selection: row.repository_selection,
        permissions: permissions!.value, events: events!.value, status: row.status, completeness: row.completeness, revision: Number(row.revision),
        scope_version: Number(row.scope_version), permissions_version: Number(row.permissions_version), scope_pending: bool(row.scope_pending),
        history_missing: bool(row.history_missing), last_success_at: success!.value, last_error: row.last_error, updated_at: updated });
    }

    const members = source.prepare('SELECT * FROM installation_repositories ORDER BY installation_ref, repository_id').all() as SourceRow[];
    const memberRows: Record<string, unknown>[] = [], memberSkips: Skips = [];
    for (const row of members) {
      const key = `${row.installation_ref} ${row.repository_id}`, success = optionalTime(row.last_success_at);
      if (!refs.has(String(row.installation_ref))) memberSkips.push({ row: key, reason: `installation ${JSON.stringify(row.installation_ref)} was not imported` });
      else if (!success) memberSkips.push({ row: key, reason: notTime('last_success_at', row.last_success_at) });
      else memberRows.push({ installation_ref: row.installation_ref, repository_id: row.repository_id, full_name: row.full_name, owner_id: row.owner_id,
        owner_login: row.owner_login, private: bool(row.private), present: bool(row.present), last_success_at: success.value });
    }

    // Senders and requesters were stored as JSON text, absent ones as the text 'null': that parses to SQL NULL.
    const events = source.prepare('SELECT * FROM installation_events ORDER BY received_at, id').all() as SourceRow[];
    const eventRows: Record<string, unknown>[] = [], eventSkips: Skips = [];
    for (const row of events) {
      const received = importTime(row.received_at), sender = json(row.sender), requester = json(row.requester);
      const reason = !received ? notTime('received_at', row.received_at) : !sender ? notJson('sender') : !requester ? notJson('requester') : null;
      if (reason) { eventSkips.push({ row: String(row.id), reason }); continue; }
      eventRows.push({ id: row.id, installation_ref: row.installation_ref, account_id: row.account_id, endpoint_id: row.endpoint_id, delivery_id: row.delivery_id,
        event: row.event, action: row.action, signature_verified: bool(row.signature_verified), received_at: received, payload_hash: row.payload_hash,
        payload: row.payload, sender: sender!.value, requester: requester!.value, evidence_type: row.evidence_type, result: row.result, revision: Number(row.revision) });
    }

    const listed = source.prepare('SELECT * FROM installed_repositories ORDER BY account_id, repository_id').all() as SourceRow[];
    const listedRows: Record<string, unknown>[] = [], listedSkips: Skips = [], hidden = new Set<string>();
    for (const row of listed) {
      const key = `${row.account_id} ${row.repository_id}`, synced = importTime(row.synced_at), checked = optionalTime(row.permissions_at);
      const permissions = json(row.permissions), subscribed = json(row.events);
      const reason = !accounts.has(String(row.account_id)) ? orphan(row) : !synced ? notTime('synced_at', row.synced_at)
        : !checked ? notTime('permissions_at', row.permissions_at) : !permissions ? notJson('permissions') : !subscribed ? notJson('events') : null;
      // Hiding belonged to the repository whichever account's row carried it, so a skipped row still hides it.
      if (bool(row.hidden)) hidden.add(String(row.repository_id));
      if (reason) { listedSkips.push({ row: key, reason }); continue; }
      listedRows.push({ account_id: row.account_id, repository_id: row.repository_id, installation_id: row.installation_id, full_name: row.full_name,
        owner_id: row.owner_id, owner_login: row.owner_login, private: bool(row.private), installed: bool(row.installed), permissions: permissions!.value,
        events: subscribed!.value, permissions_at: checked!.value, synced_at: synced });
    }
    const hiddenAt = new Date();
    const visibilityRows = [...hidden].sort().map(repository_id => ({ repository_id, hidden_by: 'migration', hidden_at: hiddenAt }));

    // The queue row and the last outcome of each account become one row. A sync running at the switch starts over:
    // its lease is cleared and it is queued again. A due time of 0 (due at once) becomes the epoch.
    const jobs = new Map((source.prepare('SELECT * FROM installation_sync_jobs').all() as SourceRow[]).map(row => [String(row.account_id), row]));
    const outcomes = new Map((source.prepare('SELECT * FROM installation_syncs').all() as SourceRow[]).map(row => [String(row.account_id), row]));
    const syncRows: Record<string, unknown>[] = [], syncSkips: Skips = [];
    const syncAccounts = [...new Set([...jobs.keys(), ...outcomes.keys()])].sort();
    for (const account of syncAccounts) {
      const job = jobs.get(account), outcome = outcomes.get(account), synced = optionalTime(outcome?.synced_at);
      const due = job ? importTime(Number(job.next_attempt) || 0) : new Date(0);
      const reason = !accounts.has(account) ? orphan({ account_id: account }) : !synced ? notTime('synced_at', outcome?.synced_at)
        : !due ? notTime('next_attempt', job?.next_attempt)
        : job && !['pending', 'running', 'retry', 'idle'].includes(String(job.state)) ? `unknown state ${JSON.stringify(job.state)}` : null;
      if (reason) { syncSkips.push({ row: account, reason }); continue; }
      syncRows.push({ account_id: account, generation: Number(job?.generation ?? 0), completed_generation: Number(job?.completed_generation ?? 0),
        state: !job ? 'idle' : job.state === 'running' ? 'pending' : job.state, attempts: Number(job?.attempts ?? 0), next_attempt: due,
        lease_token: null, lease_until: null, last_error: job?.last_error ?? null, synced_at: synced!.value, sync_error: outcome?.error ?? null,
        repositories: outcome?.repositories === null || outcome?.repositories === undefined ? null : Number(outcome.repositories) });
    }

    // A trust without a ceiling gets the level its development choice meant on the ladder (on: merge, off: issue).
    const trusted = source.prepare('SELECT * FROM trusted_organizations ORDER BY owner_id').all() as SourceRow[];
    const trustRows: Record<string, unknown>[] = [], trustSkips: Skips = [];
    for (const row of trusted) {
      const at = importTime(row.trusted_at), updated = importTime(row.updated_at);
      const ceiling = row.capability_ceiling === null || row.capability_ceiling === undefined ? (bool(row.development_enabled) ? 'merge' : 'issue') : String(row.capability_ceiling);
      const reason = !at ? notTime('trusted_at', row.trusted_at) : !updated ? notTime('updated_at', row.updated_at)
        : !ceilings.includes(ceiling) ? `unknown capability_ceiling ${JSON.stringify(ceiling)}` : null;
      if (reason) { trustSkips.push({ row: String(row.owner_id), reason }); continue; }
      trustRows.push({ owner_id: row.owner_id, owner_login: row.owner_login, trusted_by: row.trusted_by, trusted_at: at, model_id: row.model_id,
        capability_ceiling: ceiling, updated_at: updated });
    }

    return [
      { table: 'github_installations', key: ['ref'], json: ['permissions', 'events'], sourceRows: installations.length, rows: installationRows, skipped: installationSkips },
      { table: 'installation_repositories', key: ['installation_ref', 'repository_id'], sourceRows: members.length, rows: memberRows, skipped: memberSkips },
      { table: 'installation_events', key: ['id'], json: ['sender', 'requester'], sourceRows: events.length, rows: eventRows, skipped: eventSkips },
      { table: 'installed_repositories', key: ['account_id', 'repository_id'], json: ['permissions', 'events'], sourceRows: listed.length, rows: listedRows, skipped: listedSkips },
      { table: 'repository_visibility', key: ['repository_id'], sourceRows: hidden.size, rows: visibilityRows, skipped: [] },
      { table: 'account_syncs', key: ['account_id'], sourceRows: syncAccounts.length, rows: syncRows, skipped: syncSkips },
      { table: 'trusted_organizations', key: ['owner_id'], sourceRows: trusted.length, rows: trustRows, skipped: trustSkips },
    ];
  },
};
