import { createHash } from 'node:crypto';
import type { Store, Row } from '../storage/database.js';
import type { Queryable, TransactionSql } from '../db/database.js';
import { fail, randomId, type Json } from '../core/security.js';
import { lockAccount } from '../app/accounts.js';
import { invalidateStaleGrants } from '../identity/authorization.js';
import { registerTenants } from '../identity/records.js';

export const installationContractVersion = 1;
export interface InstallationRef { github_host: string; app_id: string; installation_id: string }
export type InstallationStatus = 'active' | 'pending_sync' | 'suspended' | 'deleted';
export interface InstallationSnapshot extends Json {
  contract_version: 1; installation: InstallationRef; account_id: string | null;
  target: { id: string | null; type: string | null; login: string | null };
  status: InstallationStatus; completeness: 'pending' | 'stale' | 'error' | 'complete';
  repository_selection: 'all' | 'selected' | null; permissions: Record<string, string>; events: string[];
  projection_version: number; scope_version: number; permissions_version: number;
  last_success_at: string | null; error: string | null; execution_blocked: boolean;
  evidence: { history_missing: boolean; creation_event_id: string | null; sender: Json | null; requester: Json | null;
    approval: { status: 'unknown'; label: '批准者未知' } };
}
export interface VerifiedInstallationAccess {
  github_user_id: string; target_id: string; repository_ids: string[] | null;
  can_manage: boolean; authorization_revision: string;
}
// Implemented by the identity module using the current GitHub user and official installation/repository APIs.
// A session or historical sender alone is never sufficient. Null denies all archive disclosure.
export interface InstallationIdentity {
  verifyInstallation(sessionRef: string, ref: InstallationRef): Promise<VerifiedInstallationAccess | null>;
}
export const installationRef = (ref: InstallationRef): string => {
  if (!/^[a-z0-9.-]+$/.test(ref.github_host) || !numericId(ref.app_id) || !numericId(ref.installation_id)) return fail(400, 'invalid_installation_ref');
  return `${ref.github_host}/${ref.app_id}/${ref.installation_id}`;
};
export const numericId = (value: unknown): string | null => /^(?:[1-9]\d*)$/.test(String(value ?? '')) &&
  (typeof value !== 'number' || Number.isSafeInteger(value)) ? String(value) : null;
export const accountRef = (account: Row, id: string): InstallationRef => ({ github_host: 'github.com', app_id: String(account.app_id), installation_id: id });
const person = (value: unknown): Json | null => {
  const user = value as Json | null;
  return user && numericId(user.id) ? { id: String(user.id), login: typeof user.login === 'string' ? user.login : '', type: typeof user.type === 'string' ? user.type : null } : null;
};
export const safeSyncError = (error: unknown): string => /^github_[a-z_0-9]+$/.test((error as Error)?.message || '') ? (error as Error).message : 'installation_sync_failed';

/** Queues a sync of the account's installations in the caller's transaction, which wakes the syncer when it commits. */
export async function queueInstallationSync(sql: TransactionSql, accountId: string): Promise<number> {
  const [row] = await sql<{ generation: number }[]>`INSERT INTO account_syncs (account_id, generation) VALUES (${accountId}, 1)
    ON CONFLICT (account_id) DO UPDATE SET generation = account_syncs.generation + 1,
      state = CASE WHEN account_syncs.state = 'running' THEN account_syncs.state ELSE 'pending' END, next_attempt = '-infinity'
    RETURNING generation`;
  await sql`SELECT pg_notify(${syncChannel}, ${accountId})`;
  return row!.generation;
}
export const syncChannel = 'account_sync';

/**
 * An installation's projection moved to a new revision in the caller's PostgreSQL transaction `sql`: principals whose
 * GitHub-derived grants that made stale lose them in the same transaction (design/postgresql W1 §2.4, W1d-1).
 */
export async function installationRevised(store: Store, sql: Queryable, row: Row): Promise<void> {
  await store.changes.changed('github_installations');
  await invalidateStaleGrants(store, sql, String(row.ref), Number(row.revision));
}

export function isInstallationControlEvent(event: string): boolean {
  return ['installation', 'installation_repositories', 'installation_target'].includes(event);
}

/**
 * Archives a signed installation event of a GitHub App account and applies what it revokes, in one PostgreSQL
 * transaction, before the delivery's own SQLite transaction; no network work occurs here. A delivery is archived once
 * per App, whichever of its accounts received it: 'duplicate' when it was before, 'ignored' when it is not one to archive.
 */
export async function archiveInstallationEvent(store: Store, accountId: string, endpointId: string, deliveryId: string,
  event: string, payload: Json, bytes: Buffer): Promise<'archived' | 'duplicate' | 'ignored'> {
  if (!isInstallationControlEvent(event)) return 'ignored';
  const installation = payload.installation as Json | undefined, id = numericId(installation?.id);
  return store.pg.transaction(async sql => {
    // Held until the commit, so the account cannot go while its event is archived.
    const account = await lockAccount(sql, accountId);
    if (account?.type !== 'github_app' || !id || !numericId(account.app_id)) return 'ignored';
    const appId = String(account.app_id), ref = installationRef(accountRef(account, id)), hash = createHash('sha256').update(bytes).digest('hex');
    const target = (event === 'installation_target' ? payload.account : installation?.account) as Json | undefined;
    const targetId = numericId(target?.id);
    // An organization's own App archives only the installations on that organization.
    if (account.scope_owner_id) {
      const [known] = await sql`SELECT target_id FROM github_installations WHERE ref = ${ref}`;
      if ((targetId || known?.target_id || null) !== account.scope_owner_id) return 'ignored';
    }
    // The ref and (host, App, installation id) name the same installation: a concurrent first delivery may conflict on
    // either unique index, so no arbiter is named.
    await sql`INSERT INTO github_installations (ref, github_host, app_id, installation_id, account_id, target_id, target_type, target_login, updated_at)
      VALUES (${ref}, 'github.com', ${appId}, ${id}, ${accountId}, ${targetId}, ${target?.type ? String(target.type) : null},
        ${target?.login ? String(target.login) : null}, now()) ON CONFLICT DO NOTHING`;
    // The row lock orders this delivery after any other of the same installation, and after a sync committing it.
    const [before] = await sql`SELECT * FROM github_installations WHERE ref = ${ref} FOR UPDATE`;
    if (before!.target_id) await registerTenants(store, sql, [{ id: String(before!.target_id), name: String(before!.target_login ?? before!.target_id) }]);
    if ((await sql`SELECT 1 FROM installation_events e JOIN github_installations g ON g.ref = e.installation_ref
      WHERE g.github_host = 'github.com' AND g.app_id = ${appId} AND e.delivery_id = ${deliveryId} LIMIT 1`).length) return 'duplicate';
    const action = String(payload.action || ''), negative = event === 'installation' && ['deleted', 'suspend'].includes(action);
    const selection = payload.repository_selection || installation?.repository_selection;
    const contraction = before!.repository_selection === 'all' && selection === 'selected';
    const removed = event === 'installation_repositories' && Array.isArray(payload.repositories_removed)
      ? payload.repositories_removed.map(r => numericId((r as Json)?.id)).filter((id): id is string => !!id) : [];
    // Positive payloads are evidence, never authority for restoring access. In particular created cannot undo a tombstone.
    const status = before!.status === 'deleted' ? 'deleted' : negative ? action === 'deleted' ? 'deleted' : 'suspended' : before!.status;
    const [row] = await sql`UPDATE github_installations SET revision = revision + 1, scope_version = scope_version + 1, status = ${status},
      completeness = 'stale', scope_pending = scope_pending OR ${contraction || negative},
      history_missing = history_missing AND NOT ${event === 'installation' && action === 'created'}, updated_at = now() WHERE ref = ${ref} RETURNING *`;
    const accounts = sql`SELECT id FROM accounts WHERE type = 'github_app' AND app_id = ${appId}`;
    if (negative) {
      await sql`UPDATE installed_repositories SET installed = false WHERE account_id IN (${accounts}) AND installation_id = ${id}`;
      await sql`UPDATE installation_repositories SET present = false WHERE installation_ref = ${ref}`;
    }
    if (removed.length) {
      await sql`UPDATE installed_repositories SET installed = false WHERE account_id IN (${accounts}) AND installation_id = ${id} AND repository_id = ANY(${removed})`;
      await sql`UPDATE installation_repositories SET present = false WHERE installation_ref = ${ref} AND repository_id = ANY(${removed})`;
    }
    const eventId = randomId();
    await sql`INSERT INTO installation_events (id, installation_ref, account_id, endpoint_id, delivery_id, event, action, signature_verified,
      received_at, payload_hash, payload, sender, requester, evidence_type, result, revision)
      VALUES (${eventId}, ${ref}, ${accountId}, ${endpointId}, ${deliveryId}, ${event}, ${action}, true, now(), ${hash},
        ${store.secrets.seal({ body: bytes.toString('base64') }, `installation-event:${eventId}`)}, ${jsonOrNull(sql, person(payload.sender))},
        ${jsonOrNull(sql, person(payload.requester))}, 'signed_webhook', ${negative || removed.length ? 'revocation_applied' : 'waiting_sync'}, ${row!.revision})`;
    await queueInstallationSync(sql, accountId);
    await store.changes.changed('github_installations', 'installation_repositories', ...(negative || removed.length ? ['installed_repositories'] : []));
    await installationRevised(store, sql, row!);
    return 'archived';
  });
}
const jsonOrNull = (sql: TransactionSql, value: Json | null) => value === null ? null : sql.json(value as never);

/** Whether the account may no longer act on the repository: `executionDenials` for one pair. */
export async function installationExecutionDenied(store: Store, accountId: string, repositoryId: string): Promise<boolean> {
  return (await executionDenials(store, [{ account_id: accountId, repository_id: repositoryId }])).has(`${accountId}\n${repositoryId}`);
}
/**
 * installationExecutionDenied for many (account, repository) pairs in one PostgreSQL read, on the caller's transaction
 * when there is one: the keys `<account>\n<repository>` of the pairs denied. The same rules: an organization's own App
 * refuses another owner's repository; an App's newest listing of the repository (the account's own installation first)
 * must be active, settled and present, and without one a revoked or unsettled installation of its owner refuses it.
 */
export async function executionDenials(store: Store, pairs: readonly { account_id: string; repository_id: string }[]): Promise<Set<string>> {
  const denied = new Set<string>();
  if (!pairs.length) return denied;
  const rows = await store.pg.sql`SELECT p.account_id, p.repository_id, a.type, a.scope_owner_id, coalesce(r.owner_id, i.owner_id) AS repository_owner,
      listed.status, listed.scope_pending, listed.present,
      EXISTS (SELECT 1 FROM github_installations g JOIN repositories o ON o.owner_id = g.target_id
        WHERE g.github_host = 'github.com' AND g.app_id = a.app_id AND o.id = p.repository_id AND o.account_id = p.account_id
          AND (g.status <> 'active' OR g.scope_pending)) AS unsettled
    FROM unnest(${pairs.map(pair => pair.account_id)}::text[], ${pairs.map(pair => pair.repository_id)}::text[]) AS p(account_id, repository_id)
    JOIN accounts a ON a.id = p.account_id
    LEFT JOIN repositories r ON r.id = p.repository_id
    LEFT JOIN installed_repositories i ON i.account_id = p.account_id AND i.repository_id = p.repository_id
    LEFT JOIN LATERAL (SELECT g.status, g.scope_pending, ir.present FROM installation_repositories ir
        JOIN github_installations g ON g.ref = ir.installation_ref
        LEFT JOIN installed_repositories own ON own.account_id = p.account_id AND own.installation_id = g.installation_id AND own.repository_id = ir.repository_id
        WHERE a.type = 'github_app' AND g.github_host = 'github.com' AND g.app_id = a.app_id AND ir.repository_id = p.repository_id
        ORDER BY own.repository_id IS NULL, ir.present DESC, g.updated_at DESC, g.ref LIMIT 1) listed ON true`;
  for (const row of rows) {
    const key = `${row.account_id}\n${row.repository_id}`;
    if (row.scope_owner_id && row.repository_owner && String(row.repository_owner) !== String(row.scope_owner_id)) denied.add(key);
    else if (row.type !== 'github_app') continue;
    else if (row.status !== null ? row.status !== 'active' || row.scope_pending || !row.present : row.unsettled) denied.add(key);
  }
  return denied;
}
// The same check for a registered project, through the credentials it is registered with. Task checkpoints stop on it,
// and the engine resumes their waits on it, so a task is let go exactly when its next checkpoint would pass.
export async function repositoryExecutionDenied(store: Store, repositoryId: string): Promise<boolean> {
  const account = store.directory.project(repositoryId)?.account_id;
  return account ? installationExecutionDenied(store, account, repositoryId) : false;
}

const iso = (value: unknown): string | null => value instanceof Date ? value.toISOString() : value == null ? null : String(value);

export async function installationSnapshot(store: Store, ref: string): Promise<InstallationSnapshot | null> {
  const [row] = await store.pg.sql`SELECT * FROM github_installations WHERE ref = ${ref}`; if (!row) return null;
  const [created] = await store.pg.sql`SELECT id, sender, requester FROM installation_events WHERE installation_ref = ${ref}
    AND event = 'installation' AND action = 'created' ORDER BY received_at, id LIMIT 1`;
  // A creation actor and requester are recorded facts, not an independent approval record.
  return { contract_version: installationContractVersion, installation: { github_host: row.github_host, app_id: row.app_id, installation_id: row.installation_id },
    // The owning console account, from the row itself; a historical row with no recorded owner stays null.
    account_id: row.account_id ? String(row.account_id) : null,
    target: { id: row.target_id, type: row.target_type, login: row.target_login }, status: row.status,
    completeness: row.completeness, repository_selection: row.repository_selection, permissions: row.permissions, events: row.events,
    projection_version: row.revision, scope_version: row.scope_version, permissions_version: row.permissions_version,
    last_success_at: iso(row.last_success_at), error: row.last_error, execution_blocked: row.status !== 'active' || row.scope_pending,
    evidence: { history_missing: row.history_missing, creation_event_id: created?.id || null,
      sender: created?.sender ?? null, requester: created?.requester ?? null,
      approval: { status: 'unknown', label: '批准者未知' } } };
}

/** The repositories PostgreSQL lists for an installation, as the console shows them. */
export async function installationRepositories(store: Store, ref: string): Promise<Json[]> {
  return (await store.pg.sql`SELECT repository_id, full_name, owner_id, owner_login, private, present, last_success_at
    FROM installation_repositories WHERE installation_ref = ${ref} ORDER BY repository_id`).map(row => ({ ...row, last_success_at: iso(row.last_success_at) }));
}

/** Queues a sync of the account that owns an installation, or of the App's first account when none recorded it. */
export async function queueOwnerSync(store: Store, ref: InstallationRef, targetId?: string): Promise<Json> {
  const key = installationRef(ref);
  try {
    return await store.pg.transaction(async sql => {
      // An organization's own App only serves its organization: another target's installation never queues it. A super
      // admin's request names no target.
      const [row] = await sql`SELECT account_id FROM github_installations WHERE ref = ${key}`;
      const [account] = row?.account_id ? await sql`SELECT id, scope_owner_id FROM accounts WHERE id = ${row.account_id} FOR SHARE`
        : ref.github_host === 'github.com' ? await sql`SELECT id, scope_owner_id FROM accounts WHERE type = 'github_app' AND app_id = ${ref.app_id}
          AND (scope_owner_id IS NULL OR scope_owner_id = ${targetId ?? null} OR ${targetId === undefined}) ORDER BY created_at, id LIMIT 1 FOR SHARE` : [];
      if (!account) return fail(409, 'installation_credentials_missing');
      if (targetId !== undefined && account.scope_owner_id && account.scope_owner_id !== targetId) return fail(403, 'installation_forbidden');
      return { contract_version: 1, status: 'pending', generation: await queueInstallationSync(sql, String(account.id)) };
    });
  } catch (error) {
    if ((error as { code?: string })?.code === '23503') return fail(409, 'installation_credentials_missing');
    throw error;
  }
}

export class InstallationArchive {
  constructor(readonly store: Store, readonly identity?: InstallationIdentity) {}
  private async authorize(sessionRef: string, ref: InstallationRef, manage = false): Promise<VerifiedInstallationAccess> {
    installationRef(ref);
    const access = await this.identity?.verifyInstallation(sessionRef, ref);
    if (!access || !numericId(access.github_user_id) || !numericId(access.target_id) || (manage && !access.can_manage)) return fail(403, 'installation_forbidden');
    const [row] = await this.store.pg.sql`SELECT target_id, account_id FROM github_installations WHERE ref = ${installationRef(ref)}`;
    if (row?.target_id && row.target_id !== access.target_id) return fail(403, 'installation_forbidden');
    if (row?.account_id) {
      const [acct] = await this.store.pg.sql`SELECT scope_owner_id FROM accounts WHERE id = ${row.account_id}`;
      if (acct?.scope_owner_id && String(acct.scope_owner_id) !== access.target_id) return fail(403, 'installation_forbidden');
    }
    return access;
  }
  async getInstallationSnapshot(sessionRef: string, ref: InstallationRef): Promise<InstallationSnapshot> {
    const access = await this.authorize(sessionRef, ref);
    // Installation-wide permissions/evidence are visible only after verifying the whole target account.
    if (access.repository_ids !== null) return fail(403, 'installation_target_access_required');
    return await installationSnapshot(this.store, installationRef(ref)) || { contract_version: 1, installation: ref, account_id: null,
      target: { id: access.target_id, type: null, login: null }, status: 'pending_sync', completeness: 'pending',
      repository_selection: null, permissions: {}, events: [], projection_version: 0, scope_version: 0, permissions_version: 0,
      last_success_at: null, error: null, execution_blocked: true,
      evidence: { history_missing: true, creation_event_id: null, sender: null, requester: null, approval: { status: 'unknown', label: '批准者未知' } } };
  }
  async listInstallationRepositories(sessionRef: string, ref: InstallationRef): Promise<Json> {
    const access = await this.authorize(sessionRef, ref);
    const rows = await installationRepositories(this.store, installationRef(ref));
    const snapshot = await installationSnapshot(this.store, installationRef(ref));
    return { contract_version: 1, installation: ref, status: snapshot?.status || 'pending_sync', completeness: snapshot?.completeness || 'pending',
      execution_blocked: snapshot?.execution_blocked ?? true,
      projection_version: snapshot?.projection_version || 0, scope_version: snapshot?.scope_version || 0, permissions_version: snapshot?.permissions_version || 0,
      authorization_revision: access.authorization_revision,
      repositories: rows.filter(r => access.repository_ids === null || access.repository_ids.includes(String(r.repository_id))) };
  }
  async requestInstallationSync(sessionRef: string, ref: InstallationRef): Promise<Json> {
    const access = await this.authorize(sessionRef, ref, true);
    return queueOwnerSync(this.store, ref, access.target_id);
  }
}
