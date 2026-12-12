import type { Row, Store } from '../storage/database.js';
import type { TransactionSql } from '../db/database.js';
import { oldShape } from '../db/old-sql.js';
import { fail } from '../core/security.js';

// Accounts that act on GitHub (a GitHub App, or a bot user's token), their webhook entries and whom each acts as on
// GitHub (design/postgresql, W1 §4.1). PostgreSQL holds them; they have no SQLite copy any more (W12d). Every write
// names what it changed (`store.changes.changed`): the identity directory and the redactor's credentials follow it.

export type AccountType = 'github_app' | 'bot_account';
export interface NewAccount {
  id: string; name: string; type: AccountType; app_id: string | null; credentials: string;
  /** The GitHub owner whose projects alone may use it (an organization's own App); NULL or absent: shared. */
  scope_owner_id?: string | null; created_by?: string | null;
}
export interface NewEndpoint { id: string; secret: string }
export interface AccountRecord { id: string; name: string; type: AccountType; app_id: string | null; credentials: string; credentials_revision: number; scope_owner_id: string | null }
/** What `updateAccount` sets; a field left out keeps its value. */
export interface AccountChange { name?: string; credentials?: string }

const foreignKey = (error: unknown) => (error as { code?: string })?.code === '23503';

// The webhook entries' sealed secrets are in the redactor's credential view (src/core/credential-view.ts), which reads
// them back after every commit that writes an entry or deletes an account.
const endpointsChanged = (store: Store) => store.changes.changed('endpoints');

/** Accounts in their old SQLite shape (sealed credentials included), all of them in creation order or the given ones. */
export async function accountRows(store: Store, ids?: readonly string[]): Promise<Row[]> {
  const sql = store.pg.sql;
  return oldShape(await sql`SELECT id, name, type, app_id, credentials, created_at, scope_owner_id, created_by FROM accounts
    ${ids ? sql`WHERE id = ANY(${ids}::text[])` : sql``} ORDER BY created_at, id COLLATE "C"`) as Row[];
}
export const accountRow = async (store: Store, id: string): Promise<Row | undefined> => (await accountRows(store, [id]))[0];

/**
 * Adds an account with its first webhook entries. `check` runs first in the same transaction and may refuse; an
 * organization's App counts the organization's Apps there (`scopedAccountCount`).
 */
export async function createAccount(store: Store, account: NewAccount, endpoints: NewEndpoint[] = [], check?: (sql: TransactionSql) => Promise<void>): Promise<void> {
  await store.pg.transaction(async sql => {
    await check?.(sql);
    await sql`INSERT INTO accounts (id, name, type, app_id, credentials, scope_owner_id, created_by)
      VALUES (${account.id}, ${account.name}, ${account.type}, ${account.app_id}, ${account.credentials}, ${account.scope_owner_id ?? null}, ${account.created_by ?? null})`;
    // clock_timestamp() orders entries added in one transaction.
    for (const endpoint of endpoints) await sql`INSERT INTO endpoints (id, account_id, secret) VALUES (${endpoint.id}, ${account.id}, ${endpoint.secret})`;
    await store.changes.changed('accounts');
    if (endpoints.length) await endpointsChanged(store);
  });
}

/**
 * How many Apps of their own the GitHub owner has, in the caller's transaction. Two Apps of one organization added at
 * once take turns on a transaction lock for that owner, so both cannot pass the same limit check.
 */
export async function scopedAccountCount(sql: TransactionSql, ownerId: string): Promise<number> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'accounts.scope_owner:' + ownerId}, 0))`;
  const [row] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM accounts WHERE scope_owner_id = ${ownerId}`;
  return row!.n;
}

/** Locks an account against deletion and changes for the caller's transaction. */
export async function lockAccount(sql: TransactionSql, id: string, mode: 'share' | 'update' = 'share'): Promise<AccountRecord | undefined> {
  const [row] = await sql<AccountRecord[]>`SELECT id, name, type, app_id, credentials, credentials_revision, scope_owner_id FROM accounts WHERE id = ${id}
    ${mode === 'update' ? sql`FOR UPDATE` : sql`FOR SHARE`}`;
  return row;
}

/**
 * Changes an account under a row lock. `change` gets the account as it is now and returns what to set, so a credential
 * merged into the current value (onboarding adds the OAuth client id) cannot overwrite a change committed meanwhile.
 * New credentials raise `credentials_revision`. Returns the account as changed, or undefined when there is none.
 */
export async function updateAccount(store: Store, id: string, change: (current: AccountRecord) => AccountChange): Promise<AccountRecord | undefined> {
  return store.pg.transaction(async sql => {
    const current = await lockAccount(sql, id, 'update');
    if (!current) return undefined;
    const next = change(current);
    if (next.name === undefined && next.credentials === undefined) return current;
    const [row] = await sql<AccountRecord[]>`UPDATE accounts SET name = ${next.name ?? current.name}, credentials = ${next.credentials ?? current.credentials},
      credentials_revision = credentials_revision + ${next.credentials === undefined ? 0 : 1}
      WHERE id = ${id} RETURNING id, name, type, app_id, credentials, credentials_revision, scope_owner_id`;
    await store.changes.changed('accounts');
    return row;
  });
}

/**
 * Removes an account with its webhook entries, actor, repository listing and sync state. Refused with 409 `account_has_projects` while a project uses
 * it; the account stays locked from that check to the delete, so a project started meanwhile waits and then fails.
 * `removeReferences` runs in that window and may refuse. Returns false when there is no account.
 */
export async function deleteAccount(store: Store, id: string, removeReferences: () => unknown): Promise<boolean> {
  return store.pg.transaction(async sql => {
    if (!await lockAccount(sql, id, 'update')) return false;
    if ((await sql`SELECT 1 FROM repositories WHERE account_id = ${id} LIMIT 1`).length) fail(409, 'account_has_projects');
    await removeReferences();
    // Its deliveries' receipts; the archived deliveries stay, as they always did.
    await sql`DELETE FROM processed_deliveries WHERE account_id = ${id}`;
    await sql`DELETE FROM accounts WHERE id = ${id}`;
    await store.changes.changed('accounts', 'installed_repositories');
    await endpointsChanged(store);
    return true;
  });
}

/** Adds a webhook entry to an account; 404 when the account is gone. */
export async function createEndpoint(store: Store, accountId: string, endpoint: NewEndpoint): Promise<void> {
  try {
    await store.pg.transaction(async sql => {
      await sql`INSERT INTO endpoints (id, account_id, secret) VALUES (${endpoint.id}, ${accountId}, ${endpoint.secret})`;
      await endpointsChanged(store);
    });
  } catch (error) { if (foreignKey(error)) fail(404, 'account_not_found'); throw error; }
}

/** Replaces an entry's sealed secret; false when the account has no such entry. */
export async function updateEndpointSecret(store: Store, accountId: string, id: string, secret: string): Promise<boolean> {
  return store.pg.transaction(async sql => {
    const updated = await sql`UPDATE endpoints SET secret = ${secret} WHERE id = ${id} AND account_id = ${accountId} RETURNING id`;
    if (updated.length) await endpointsChanged(store);
    return updated.length > 0;
  });
}

/** The account's first webhook entry: the one an App created by the wizard points its webhook at. */
export async function firstEndpoint(store: Store, accountId: string): Promise<string | undefined> {
  const [row] = await store.pg.sql<{ id: string }[]>`SELECT id FROM endpoints WHERE account_id = ${accountId} ORDER BY created_at, id LIMIT 1`;
  return row?.id;
}

/**
 * Remembers whom an account acts as on GitHub (its login, and the numeric id once known), as early as possible: during
 * onboarding, the App permission check, installation sync and when a GitHub client identifies itself. A known numeric
 * id is never replaced by an empty one, and nothing is written while the stored values are current, so the hot path
 * (every client that identifies itself) costs one primary-key read. An account deleted meanwhile has nothing to remember.
 */
export async function recordAccountActor(store: Store, accountId: string, login: string, actorId = ''): Promise<void> {
  const id = String(accountId || '').trim(), cleanLogin = String(login || '').trim(), cleanActorId = String(actorId || '').trim();
  if (!id || !cleanLogin) return;
  const [known] = await store.pg.sql`SELECT actor_id, login FROM github_actors WHERE account_id = ${id}`;
  if (known && known.login === cleanLogin && (!cleanActorId || known.actor_id === cleanActorId)) return;
  try {
    await store.pg.transaction(async sql => {
      await sql`INSERT INTO github_actors (account_id, actor_id, login, updated_at) VALUES (${id}, ${cleanActorId}, ${cleanLogin}, now())
        ON CONFLICT (account_id) DO UPDATE SET
          actor_id = CASE WHEN excluded.actor_id <> '' THEN excluded.actor_id ELSE github_actors.actor_id END,
          login = excluded.login, updated_at = excluded.updated_at
        WHERE (excluded.actor_id <> '' AND github_actors.actor_id <> excluded.actor_id) OR github_actors.login <> excluded.login`;
    });
  } catch (error) { if (!foreignKey(error)) throw error; }
}
