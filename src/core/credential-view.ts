import { MemoryView, type Wanted } from '../db/memory-view.js';
import type { Queryable } from '../db/database.js';
import type { Store } from '../storage/database.js';

// The sealed credentials the synchronous redactor (src/core/redaction.ts) registers, in memory (design/postgresql W12d):
// the accounts' GitHub credentials, the webhook entries' secrets and the project secret values. The redactor runs on
// every text a trace, a message or a publication writes, so it cannot read PostgreSQL. Each process reloads the rows
// a writer of this process names (the mirror's announcements, `Store` wires them) before that writer's transaction
// resolves, and every other process reads back the row migration 0034 names in its `credential_view` notification, so
// a credential added or rotated by another control plane is redacted here too.

type Part = 'accounts' | 'endpoints' | 'secrets' | 'channels' | 'subscriptions';
export interface SealedCredential { id: string; sealed: string }
export interface SealedSecret extends SealedCredential { repository_id: string }
const byPrefix: Record<string, Part> = { a: 'accounts', e: 'endpoints', s: 'secrets', c: 'channels', u: 'subscriptions' };

export class CredentialView extends MemoryView<Part> {
  private channelRows = new Map<string, SealedCredential>();
  private accountRows = new Map<string, SealedCredential>();
  private endpointRows = new Map<string, SealedCredential>();
  private secretRows = new Map<string, SealedSecret>();
  private subscriptionRows = new Map<string, SealedCredential>();
  /** The rows of each part by id, rebuilt after a read changed the part. */
  private lists = new Map<Part, SealedCredential[]>();

  constructor(store: Store) { super(store.pg, 'credential_view', ['accounts', 'endpoints', 'secrets', 'channels', 'subscriptions'], 'credentials'); }

  protected async read(sql: Queryable, part: Part, wanted: Wanted): Promise<() => void> {
    const keys = wanted === 'all' ? null : [...wanted], only = keys ? sql`AND id = ANY(${keys}::text[])` : sql``;
    // A row that no longer qualifies (credentials cleared, a secret made plain) is dropped like a deleted one.
    const rows = part === 'accounts' ? await sql`SELECT id, credentials AS sealed FROM accounts WHERE credentials <> '{}' ${only}`
      : part === 'endpoints' ? await sql`SELECT id, secret AS sealed FROM endpoints WHERE true ${only}`
      : part === 'channels' ? await sql`SELECT id, sealed FROM channel_credentials WHERE true ${only}`
      : part === 'subscriptions' ? await sql`SELECT id, credentials_enc AS sealed FROM cli_subscription_accounts WHERE credentials_enc <> '' ${only}`
      : await sql`SELECT id, repository_id, value_sealed AS sealed FROM project_secret_variables
          WHERE is_secret = 1 AND has_value = 1 AND value_sealed IS NOT NULL ${only}`;
    return () => {
      const map: Map<string, SealedCredential> = part === 'accounts' ? this.accountRows : part === 'endpoints' ? this.endpointRows
        : part === 'channels' ? this.channelRows : part === 'subscriptions' ? this.subscriptionRows : this.secretRows;
      if (!keys) map.clear(); else for (const id of keys) map.delete(id);
      for (const row of rows) map.set(String(row.id), { id: String(row.id), sealed: String(row.sealed),
        ...(part === 'secrets' ? { repository_id: String(row.repository_id) } : {}) });
      this.lists.delete(part);
    };
  }
  protected parse(payload: string): [Part, string] | null {
    const part = byPrefix[payload.slice(0, 1)];
    return part && payload[1] === ':' ? [part, payload.slice(2)] : null;
  }

  channels(): readonly SealedCredential[] { return this.list('channels', this.channelRows); }
  accounts(): readonly SealedCredential[] { return this.list('accounts', this.accountRows); }
  endpoints(): readonly SealedCredential[] { return this.list('endpoints', this.endpointRows); }
  subscriptions(): readonly SealedCredential[] { return this.list('subscriptions', this.subscriptionRows); }
  /** The secret values of one project, or of every project. */
  secrets(project: string | null): readonly SealedSecret[] {
    const all = this.list('secrets', this.secretRows) as SealedSecret[];
    return project === null ? all : all.filter(row => row.repository_id === project);
  }
  // By id, so one set of credentials always gives the redactor the same rows in the same order.
  private list(part: Part, map: Map<string, SealedCredential>): readonly SealedCredential[] {
    this.ready();
    let list = this.lists.get(part);
    if (!list) this.lists.set(part, list = [...map.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return list;
  }
}

const views = new WeakMap<Store, CredentialView>();
export function credentialView(store: Store): CredentialView {
  let view = views.get(store);
  if (!view) views.set(store, view = new CredentialView(store));
  return view;
}
/** The parts each table's writers name (through the mirror's announcements) and that this process reads back. */
export const credentialTables: Record<string, Part> = { accounts: 'accounts', endpoints: 'endpoints', project_secret_variables: 'secrets', channel_credentials: 'channels', cli_subscription_accounts: 'subscriptions' };
