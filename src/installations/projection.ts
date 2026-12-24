import { isDeepStrictEqual } from 'node:util';
import type { Store, Row } from '../storage/database.js';
import type { TransactionSql } from '../db/database.js';
import { randomId, type Json } from '../core/security.js';
import { accountRef, installationRef, installationRevised, numericId, safeSyncError, syncChannel } from './archive.js';
import { registerTenants } from '../identity/records.js';

// The per-account sync queue (`account_syncs`, design/postgresql W1 §4.3). A syncer claims an account with a conditional
// update, so of two processes or two requests only one gets the lease; it renews the lease while it reads GitHub and
// commits the snapshot only while the lease and every installation revision it started from still hold.

export interface SyncClaim { accountId: string; generation: number; token: string }
const leaseSeconds = 60;

/** Claims the account's sync, queueing it first when it is idle; null while another syncer holds a live lease. */
export async function claimInstallationSync(store: Store, accountId: string): Promise<SyncClaim | null> {
  try {
    return await store.pg.transaction(async sql => {
      await sql`INSERT INTO account_syncs (account_id, generation) VALUES (${accountId}, 1)
        ON CONFLICT (account_id) DO UPDATE SET generation = account_syncs.generation + CASE WHEN account_syncs.state = 'idle' THEN 1 ELSE 0 END,
          state = CASE WHEN account_syncs.state = 'idle' THEN 'pending' ELSE account_syncs.state END`;
      const token = randomId();
      const [claim] = await sql<{ generation: number }[]>`UPDATE account_syncs SET state = 'running', lease_token = ${token},
        lease_until = now() + ${leaseSeconds} * interval '1 second', attempts = attempts + 1
        WHERE account_id = ${accountId} AND NOT (state = 'running' AND lease_until > now()) RETURNING generation`;
      return claim ? { accountId, generation: claim.generation, token } : null;
    });
  } catch (error) {
    if ((error as { code?: string })?.code === '23503') throw new Error('account_not_found');
    throw error;
  }
}

/** Keeps the leases alive while a syncer waits on GitHub. */
export async function renewSyncLeases(store: Store, claims: SyncClaim[]): Promise<void> {
  if (!claims.length) return;
  await store.pg.sql`UPDATE account_syncs SET lease_until = now() + ${leaseSeconds} * interval '1 second'
    FROM unnest(${claims.map(claim => claim.accountId)}::text[], ${claims.map(claim => claim.token)}::text[]) AS c(account_id, token)
    WHERE account_syncs.account_id = c.account_id AND account_syncs.lease_token = c.token`;
}

/** Locks the claim's queue row for the commit; a new generation or a lost lease supersedes the snapshot. */
export async function lockSyncClaim(sql: TransactionSql, claim: SyncClaim): Promise<void> {
  const [row] = await sql`SELECT 1 FROM account_syncs WHERE account_id = ${claim.accountId} AND generation = ${claim.generation}
    AND lease_token = ${claim.token} AND lease_until > now() FOR UPDATE`;
  if (!row) throw new Error('github_installation_sync_superseded');
}

export async function finishInstallationSync(store: Store, claim: SyncClaim, error?: unknown): Promise<void> {
  await store.pg.transaction(async sql => {
    const [job] = await sql<{ generation: number; attempts: number }[]>`SELECT generation, attempts FROM account_syncs
      WHERE account_id = ${claim.accountId} AND lease_token = ${claim.token} FOR UPDATE`;
    if (!job) return;
    const superseded = job.generation !== claim.generation || (error as Error)?.message === 'github_installation_sync_superseded';
    const code = error && !superseded ? safeSyncError(error) : null;
    let delay = code ? Math.min(10 * 60_000, 1000 * 2 ** Math.min(job.attempts, 9)) : 0;
    // A quota refusal waits for the account's windows to reopen (at most an hour), not only for the backoff.
    if (code === 'github_rate_limited' || code === 'github_http_429' || code === 'github_http_403') {
      const [limit] = await sql`SELECT max(greatest(coalesce(limited_until, 0), CASE WHEN remaining = 0 THEN coalesce(reset_at, 0) ELSE 0 END)) AS until
        FROM github_rate_limits WHERE account_id = ${claim.accountId}`;
      const until = Number(limit?.until || 0), now = Date.now();
      if (until > now) delay = Math.max(delay, Math.min(until - now, 60 * 60_000));
    }
    await sql`UPDATE account_syncs SET state = ${superseded ? 'pending' : code ? 'retry' : 'idle'},
      completed_generation = ${error || superseded ? sql`completed_generation` : claim.generation},
      lease_token = NULL, lease_until = NULL, last_error = ${code},
      next_attempt = ${code ? sql`now() + ${delay} * interval '1 millisecond'` : sql`'-infinity'`},
      attempts = ${error || superseded ? sql`attempts` : 0} WHERE account_id = ${claim.accountId}`;
    // A superseded snapshot runs again at once, for the generation that superseded it.
    if (superseded) await sql`SELECT pg_notify(${syncChannel}, ${claim.accountId})`;
    if (code) {
      await sql`UPDATE github_installations SET completeness = 'error', last_error = ${code} WHERE account_id = ${claim.accountId} AND status <> 'deleted'`;
      await store.changes.changed('github_installations');
    }
    if (!error && !superseded) await sql`UPDATE installation_events SET result = 'synchronized' WHERE account_id = ${claim.accountId}
      AND result IN ('waiting_sync', 'revocation_applied')`;
  });
}

export function validateInstallation(installation: Json, appId: string): void {
  const target = installation.account as Json | undefined;
  if (!numericId(installation.id) || !numericId(target?.id) || !['User', 'Organization'].includes(String(target?.type)) ||
    typeof target?.login !== 'string' || !['all', 'selected'].includes(String(installation.repository_selection)) ||
    (installation.app_id !== undefined && String(installation.app_id) !== appId) ||
    !installation.permissions || typeof installation.permissions !== 'object' || Array.isArray(installation.permissions) ||
    Object.entries(installation.permissions).some(([key, value]) => !/^[a-z_]+$/.test(key) || !['read', 'write', 'admin'].includes(String(value))) ||
    !Array.isArray(installation.events) || installation.events.some(event => typeof event !== 'string' || !/^[a-z_]+$/.test(event)))
    throw new Error('github_invalid_installation');
}

/** A repository of a full listing, as the projection stores it. */
export interface ListedRepository { repository_id: string; installation_id: string | null; full_name: string; owner_id: string; owner_login: string; private: boolean }

/**
 * Replaces an App account's installation projection with a complete listing, which every installation and repository
 * page succeeded to produce. Runs in the caller's PostgreSQL transaction (a savepoint of it), or in its own.
 */
export async function commitInstallationProjection(store: Store, account: Row, installations: Json[], repos: ListedRepository[], now: string): Promise<void> {
  // A caller may pass the rows as an old SQLite row kept them, with 0/1 for private.
  repos = repos.map(r => ({ ...r, private: Boolean(r.private) }));
  // An organization's own App projects only the installations and repositories of that organization.
  const scopeOwnerId = account.scope_owner_id ? String(account.scope_owner_id) : null;
  if (scopeOwnerId) {
    installations = installations.filter(installation => String((installation.account as Json | undefined)?.id ?? '') === scopeOwnerId);
    repos = repos.filter(r => r.owner_id === scopeOwnerId);
  }
  await store.pg.transaction(async sql => {
    const seen = new Set<string>(), appId = String(account.app_id);
    for (const installation of installations) {
      const id = String(installation.id), ref = installationRef(accountRef(account, id)), target = installation.account as Json;
      seen.add(ref);
      await registerTenants(store, sql, [{ id: String(target.id), name: String(target.login) }]);
      await sql`INSERT INTO github_installations (ref, github_host, app_id, installation_id, account_id, updated_at)
        VALUES (${ref}, 'github.com', ${appId}, ${id}, ${account.id}, ${now}) ON CONFLICT DO NOTHING`;
      const [before] = await sql`SELECT * FROM github_installations WHERE ref = ${ref} FOR UPDATE`;
      // Deleted installation IDs are terminal. Suspension recovery has already received an authoritative reread.
      const status = before!.status === 'deleted' ? 'deleted' : installation.suspended_at ? 'suspended' : 'active';
      const stored = new Map((await sql`SELECT repository_id, full_name, owner_id, private, present FROM installation_repositories
        WHERE installation_ref = ${ref}`).map(row => [String(row.repository_id), row]));
      const previousIds = [...stored.values()].filter(row => row.present).map(row => String(row.repository_id));
      const incoming = status === 'active' ? repos.filter(r => r.installation_id === id) : [];
      const removed = previousIds.filter(repositoryId => !incoming.some(r => r.repository_id === repositoryId));
      const scopeChanged = status !== before!.status || before!.repository_selection !== installation.repository_selection ||
        previousIds.length !== incoming.length || removed.length > 0 || incoming.some(r => {
          const old = stored.get(r.repository_id);
          return !old || old.full_name !== r.full_name || old.owner_id !== r.owner_id || old.private !== r.private;
        });
      const permissionsChanged = !isDeepStrictEqual(before!.permissions, installation.permissions) || !isDeepStrictEqual(before!.events, installation.events);
      const changed = scopeChanged || permissionsChanged || before!.target_login !== target.login || before!.target_id !== String(target.id) ||
        before!.completeness !== 'complete' || before!.scope_pending;
      const [row] = await sql`UPDATE github_installations SET account_id = ${account.id}, target_id = ${String(target.id)}, target_type = ${String(target.type)},
        target_login = ${String(target.login)}, repository_selection = ${String(installation.repository_selection)},
        permissions = ${sql.json(installation.permissions as never)}, events = ${sql.json(installation.events as never)}, status = ${status},
        completeness = 'complete', scope_pending = false, revision = revision + ${Number(changed)}, scope_version = scope_version + ${Number(scopeChanged)},
        permissions_version = permissions_version + ${Number(permissionsChanged)}, last_success_at = ${now}, last_error = NULL, updated_at = ${now}
        WHERE ref = ${ref} RETURNING *`;
      await sql`UPDATE installation_repositories SET present = false WHERE installation_ref = ${ref}`;
      for (const r of incoming) await sql`INSERT INTO installation_repositories (installation_ref, repository_id, full_name, owner_id, owner_login, private, present, last_success_at)
        VALUES (${ref}, ${r.repository_id}, ${r.full_name}, ${r.owner_id}, ${r.owner_login}, ${r.private}, true, ${now})
        ON CONFLICT (installation_ref, repository_id) DO UPDATE SET full_name = excluded.full_name, owner_id = excluded.owner_id,
          owner_login = excluded.owner_login, private = excluded.private, present = true, last_success_at = excluded.last_success_at`;
      if (status !== 'active') await sql`UPDATE installed_repositories SET installed = false WHERE account_id = ${account.id} AND installation_id = ${id}`;
      if (changed) await installationRevised(store, sql, row!);
    }
    for (const old of await sql`SELECT * FROM github_installations WHERE account_id = ${account.id} ORDER BY ref FOR UPDATE`) {
      if (seen.has(old.ref)) continue;
      if (old.status === 'deleted') {
        if (old.completeness !== 'complete' || old.scope_pending || old.last_error) {
          const [row] = await sql`UPDATE github_installations SET completeness = 'complete', scope_pending = false, last_error = NULL,
            revision = revision + 1, last_success_at = ${now}, updated_at = ${now} WHERE ref = ${old.ref} RETURNING *`;
          await installationRevised(store, sql, row!);
        }
        continue;
      }
      const [row] = await sql`UPDATE github_installations SET status = 'deleted', completeness = 'complete', scope_pending = false,
        revision = revision + 1, scope_version = scope_version + 1, last_success_at = ${now}, last_error = NULL, updated_at = ${now}
        WHERE ref = ${old.ref} RETURNING *`;
      await sql`UPDATE installation_repositories SET present = false WHERE installation_ref = ${old.ref}`;
      await installationRevised(store, sql, row!);
    }
    await store.changes.changed('github_installations', 'installation_repositories', 'installed_repositories');
    // Administrative activation and hidden flags are never changed here; the caller renames registered projects after the commit.
  });
}
