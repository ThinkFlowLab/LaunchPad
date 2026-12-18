import { restoreSequence } from './engine.js';
import { hasSourceTable } from './convert.js';
import type { DatabaseSync } from 'node:sqlite';
import type { ImportStep, ImportedTable } from './control.js';
import { importBool, importJson, importOptionalTime, importTime, notJson, notTime } from './convert.js';

// Console users and their sessions, principals, their grants and external identities, and the manual delegations
// (W1 §4.4, §4.5, §5). Tenants came with the projects (accounts step). Login and binding states are not moved: they
// expire during the downtime. Quarantine, authorization events and cursors no longer exist.

type SourceRow = Record<string, unknown>;
type Skips = ImportedTable['skipped'];
const scopes = ['platform', 'tenant', 'project'];

export const identityImport: ImportStep = {
  name: 'identity',
  // Legacy group employees became repository assistant bindings, whose principals and grants this step moves (#849).
  requires: ['channel_service_bindings_migrated'],
  read(source: DatabaseSync): ImportedTable[] {
    // Every user has its principal since identity migration 1; without it the users would arrive without authority.
    if (!source.prepare('SELECT 1 FROM identity_migrations WHERE version = 1').get())
      throw new Error('the source has not run identity migration 1, which gives each user its principal');
    const all = (query: string) => source.prepare(query).all() as SourceRow[];

    const users = all('SELECT * FROM users ORDER BY id'), userIds = new Set<string>();
    const userRows: Record<string, unknown>[] = [], userSkips: Skips = [];
    for (const row of users) {
      if (!['super_admin', 'project_admin'].includes(String(row.role))) { userSkips.push({ row: String(row.id), reason: `unknown role ${JSON.stringify(row.role)}` }); continue; }
      userIds.add(String(row.id));
      userRows.push({ id: row.id, username: row.username, password_hash: row.password_hash, role: row.role, active: importBool(row.active) });
    }
    const noUser = (row: SourceRow) => `user ${JSON.stringify(row.user_id)} was not imported`;

    // Only sessions still valid: the others could never be used again.
    const sessions = all('SELECT * FROM sessions ORDER BY token_hash'), now = Date.now();
    const sessionRows: Record<string, unknown>[] = [], sessionSkips: Skips = [];
    for (const row of sessions) {
      const key = String(row.token_hash).slice(0, 12), expires = importTime(row.expires_at);
      if (!userIds.has(String(row.user_id))) sessionSkips.push({ row: key, reason: noUser(row) });
      else if (!expires) sessionSkips.push({ row: key, reason: notTime('expires_at', row.expires_at) });
      else if (expires.getTime() <= now) sessionSkips.push({ row: key, reason: 'expired' });
      else sessionRows.push({ token_hash: row.token_hash, user_id: row.user_id, csrf: row.csrf, tenant_id: row.tenant_id ?? null,
        identity_id: row.identity_id ?? null, expires_at: expires });
    }

    // A deleted user's principal stays, inactive, without its user.
    const principals = all('SELECT * FROM principals ORDER BY id'), principalIds = new Set<string>();
    const principalRows: Record<string, unknown>[] = [], principalSkips: Skips = [];
    for (const row of principals) {
      if (!['human', 'service'].includes(String(row.kind))) { principalSkips.push({ row: String(row.id), reason: `unknown kind ${JSON.stringify(row.kind)}` }); continue; }
      principalIds.add(String(row.id));
      principalRows.push({ id: row.id, kind: row.kind, user_id: row.user_id !== null && userIds.has(String(row.user_id)) ? row.user_id : null,
        authorization_revision: Number(row.authorization_revision), active: importBool(row.active), project_id: row.project_id ?? null,
        tenant_id: row.tenant_id ?? null, maintenance: row.maintenance ?? null });
    }
    const noPrincipal = (row: SourceRow) => `principal ${JSON.stringify(row.principal_id)} was not imported`;

    // A manual delegation from before verification times kept 0, now NULL; a grant waiting for verification kept an
    // expiry of 0, now the epoch: both still read as before.
    const grants = all('SELECT * FROM scoped_grants ORDER BY id');
    const grantRows: Record<string, unknown>[] = [], grantSkips: Skips = [];
    for (const row of grants) {
      const capabilities = importJson(row.capabilities), verified = row.verified_at === 0 ? { value: null } : importOptionalTime(row.verified_at);
      const expires = importOptionalTime(row.expires_at), revoked = importOptionalTime(row.revoked_at);
      const reason = !principalIds.has(String(row.principal_id)) ? noPrincipal(row)
        : !scopes.includes(String(row.scope)) ? `unknown scope ${JSON.stringify(row.scope)}`
        : !capabilities || !Array.isArray(capabilities.value) ? notJson('capabilities')
        : !verified ? notTime('verified_at', row.verified_at) : !expires ? notTime('expires_at', row.expires_at)
        : !revoked ? notTime('revoked_at', row.revoked_at) : null;
      if (reason) { grantSkips.push({ row: String(row.id), reason }); continue; }
      grantRows.push({ id: row.id, principal_id: row.principal_id, tenant_id: row.tenant_id ?? null, project_id: row.project_id ?? null, scope: row.scope,
        role: row.role, capabilities: capabilities!.value, source: row.source, policy: row.policy, grantor_id: row.grantor_id ?? null, evidence: row.evidence,
        verified_at: verified!.value, expires_at: expires!.value, revoked_at: revoked!.value, installation_ref: row.installation_ref ?? null,
        installation_revision: row.installation_revision === null ? null : Number(row.installation_revision) });
    }

    const identities = all('SELECT * FROM external_identities ORDER BY id');
    const identityRows: Record<string, unknown>[] = [], identitySkips: Skips = [];
    for (const row of identities) {
      const issues = importJson(row.verification_issues), verified = importTime(row.verified_at);
      const expires = importOptionalTime(row.expires_at), refresh = importOptionalTime(row.refresh_expires_at);
      const reason = !principalIds.has(String(row.principal_id)) ? noPrincipal(row)
        : !issues || issues.value !== null && !Array.isArray(issues.value) ? notJson('verification_issues')
        : !verified ? notTime('verified_at', row.verified_at) : !expires ? notTime('expires_at', row.expires_at)
        : !refresh ? notTime('refresh_expires_at', row.refresh_expires_at) : null;
      if (reason) { identitySkips.push({ row: String(row.id), reason }); continue; }
      identityRows.push({ id: row.id, principal_id: row.principal_id, provider: row.provider, host: row.host, connector: row.connector,
        external_tenant: row.external_tenant, external_actor: row.external_actor, display_name: row.display_name, credentials: row.credentials ?? null,
        status: row.status, verification_issues: issues!.value, verified_at: verified, expires_at: expires!.value, refresh_expires_at: refresh!.value });
    }

    const delegations = (table: string, column: string) => {
      const rows = all(`SELECT user_id, ${column} FROM ${table} ORDER BY user_id, ${column}`), written: Record<string, unknown>[] = [], skipped: Skips = [];
      for (const row of rows) {
        if (userIds.has(String(row.user_id))) written.push({ user_id: row.user_id, [column]: row[column] });
        else skipped.push({ row: `${row.user_id} ${row[column]}`, reason: noUser(row) });
      }
      return { table, key: ['user_id', column], sourceRows: rows.length, rows: written, skipped };
    };
    // Explicit user profiles and their content-free audit (0051). Legacy SQLite files predate them; a newer source that
    // has the tables moves them as they are (sealed profile stays encrypted, audit has only field names).
    const profileTables: ImportedTable[] = [];
    if (hasSourceTable(source, 'user_profiles')) {
      const rows = all('SELECT * FROM user_profiles ORDER BY user_id'), written: Record<string, unknown>[] = [], skipped: Skips = [];
      for (const row of rows) {
        const created = importTime(row.created_at), updated = importTime(row.updated_at);
        const reason = !userIds.has(String(row.user_id)) ? noUser(row)
          : !created ? notTime('created_at', row.created_at) : !updated ? notTime('updated_at', row.updated_at) : null;
        if (reason) { skipped.push({ row: String(row.user_id), reason }); continue; }
        written.push({ user_id: row.user_id, schema_version: Number(row.schema_version ?? 1), revision: Number(row.revision ?? 0),
          profile_sealed: row.profile_sealed ?? null, privacy_epoch: Number(row.privacy_epoch ?? 0), created_at: created, updated_at: updated });
      }
      profileTables.push({ table: 'user_profiles', key: ['user_id'], sourceRows: rows.length, rows: written, skipped });
    }
    if (hasSourceTable(source, 'profile_audit')) {
      const rows = all('SELECT * FROM profile_audit ORDER BY id'), written: Record<string, unknown>[] = [], skipped: Skips = [];
      for (const row of rows) {
        const matches = typeof row.changed_field_names === 'string' ? importJson(row.changed_field_names) : { value: row.changed_field_names ?? [] };
        const changed = matches?.value;
        const created = importTime(row.created_at);
        const reason = !matches || !Array.isArray(changed) ? notJson('changed_field_names')
          : !created ? notTime('created_at', row.created_at) : null;
        if (reason) { skipped.push({ row: String(row.id), reason }); continue; }
        written.push({ id: Number(row.id), actor_id: row.actor_id, action: row.action, resource_id: row.resource_id,
          revision: Number(row.revision), changed_field_names: changed, created_at: created });
      }
      profileTables.push({ table: 'profile_audit', key: ['id'], sourceRows: rows.length, rows: written, skipped });
    }
    return [
      { table: 'users', key: ['id'], sourceRows: users.length, rows: userRows, skipped: userSkips },
      { table: 'sessions', key: ['token_hash'], sourceRows: sessions.length, rows: sessionRows, skipped: sessionSkips },
      { table: 'principals', key: ['id'], sourceRows: principals.length, rows: principalRows, skipped: principalSkips },
      { table: 'scoped_grants', key: ['id'], json: ['capabilities'], sourceRows: grants.length, rows: grantRows, skipped: grantSkips },
      { table: 'external_identities', key: ['id'], json: ['verification_issues'], sourceRows: identities.length, rows: identityRows, skipped: identitySkips },
      delegations('project_admin_assignments', 'repository_id'),
      delegations('project_admin_organizations', 'owner_id'),
      ...profileTables,
    ];
  },
  async finish(sql, source) {
    if (hasSourceTable(source, 'profile_audit')) await restoreSequence(sql, source, 'profile_audit', 'id');
  },
};
