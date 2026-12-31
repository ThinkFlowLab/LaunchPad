import { createHash } from 'node:crypto';
import type { Store } from '../storage/database.js';
import { Redactor } from '../../runner/credential-redaction.mjs';
import { channelCredentialRows } from '../channels/repo.js';
import { sshTargetView } from '../projects/ssh-view.js';
import { credentialView } from './credential-view.js';
import { modelCatalog } from '../models/catalog.js';

export { githubTokenSource, publicText, publicContent } from '../../runner/credential-redaction.mjs';

const fields: Record<string, string[]> = {
  account: ['token', 'private_key', 'webhook_secret', 'oauth_client_secret'],
  model: ['value'], endpoint: ['value'],
  'ssh-target': ['password', 'private_key', 'jump_private_key'],
  'project-secret': ['value'],
  'channel-credential': ['app_secret', 'verification_token', 'encrypt_key', 'app_ticket'],
  'cli-subscription': ['access_token', 'refresh_token', 'id_token'],
};
// One entry per project (and '' for deployment-wide callers): a project's SSH secrets make its row set differ, and
// callers with and without a project alternate on the trace path, so one shared entry would be rebuilt every time.
const cache = new WeakMap<Store, Map<string, { revision: string; redactor: Redactor; fingerprint: string }>>();
const cachedProjects = 256;
// Bump if built-in public-board redaction rules change so unchanged historical shards re-redact once.
const redactionFingerprintVersion = 'public-board-redaction:v2';

function loadConfiguredRedactor(store: Store, project: string | null = null) {
  // Accounts, webhook entries, project secrets, channel credentials and SSH targets live in PostgreSQL only; their
  // in-memory sets follow every commit that writes one (src/core/credential-view.ts), and the models' keys come from the
  // model catalog's view (src/models/catalog.ts), which the store loads first at start. A project's SSH secrets are its
  // own targets' and those of the shared ones bound to it.
  const ssh = sshTargetView(store), credentials = credentialView(store);
  const rows = [...credentials.accounts().map(row => ({ kind: 'account', id: row.id, sealed: row.sealed })),
    ...modelCatalog(store).models().filter(row => row.api_key !== null).map(row => ({ kind: 'model', id: row.id, sealed: row.api_key })),
    ...credentials.secrets(project).map(row => ({ kind: 'project-secret', id: row.id, sealed: row.sealed })),
    ...(project === null ? [] : ssh.all().filter(row => row.owner_project === project || ssh.linked(String(row.id), project))
      .map(row => ({ kind: 'ssh-target', id: row.id, sealed: row.sealed }))),
    ...credentials.endpoints().map(row => ({ kind: 'endpoint', id: row.id, sealed: row.sealed })),
    ...credentials.subscriptions().map(row => ({ kind: 'cli-subscription', id: row.id, sealed: row.sealed })),
    ...channelCredentialRows(store).map(row => ({ kind: 'channel-credential', id: row.id, sealed: row.sealed }))];
  const revision = JSON.stringify(rows), entries = cache.get(store) ?? new Map(), key = project ?? '', current = entries.get(key);
  if (!cache.has(store)) cache.set(store, entries);
  if (current?.revision === revision) return current;
  const redactor = new Redactor();
  for (const row of rows) {
    const credential = store.secrets.open(row.sealed, row.kind + ':' + row.id);
    for (const field of fields[row.kind]!) {
      if (row.kind === 'ssh-target') redactor.addExact(credential[field]);
      else redactor.add(credential[field]);
    }
  }
  const hash = createHash('sha256').update(redactionFingerprintVersion);
  for (const value of [...redactor.values].sort()) hash.update('\0').update(value);
  const entry = { revision, redactor, fingerprint: hash.digest('hex') };
  entries.delete(key); entries.set(key, entry);
  if (entries.size > cachedProjects) entries.delete(entries.keys().next().value!);
  return entry;
}

// Rotations, deletions and rolled-back updates must take effect immediately. Reuse the compiled
// literals while the sealed rows are unchanged, including on the trace and message-history paths.
export function configuredRedactor(store: Store, project: string | null = null): Pick<Redactor, 'clean' | 'text' | 'values' | 'publicationPattern'> {
  return loadConfiguredRedactor(store, project).redactor;
}

/** One-way SHA-256 digest of the active registered credential set; changes whenever any credential is added, rotated or removed. */
export function configuredRedactorFingerprint(store: Store, project: string | null = null): string {
  return loadConfiguredRedactor(store, project).fingerprint;
}

// A delivery body and a management receipt reach the console, and the same accepted body leaves the control plane
// towards an external subscriber. A credential in either copy must not leave the server, so every exit shares one rule.
// A key whose name is exactly one of these loses its value at every depth, in objects and in array elements; nothing is
// inferred from a value's shape, so a field this list does not name is returned exactly as it was stored.
export const credentialKey = /^(?:token|access_token|refresh_token|id_token|credentials_enc|secret|password|passphrase|authorization|cookie|private_key|jump_private_key|private_key_passphrase|jump_private_key_passphrase)$/i;
export function redactEgress(value: any): any {
  if (Array.isArray(value)) return value.map(redactEgress);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, credentialKey.test(key) ? '[redacted]' : redactEgress(item)]));
  return value;
}

/** A publication can also register its freshly issued tokens. Its deployment-wide set stays in the control plane. */
export function registeredRedactor(store: Store, redactor = new Redactor()) {
  for (const value of configuredRedactor(store).values) redactor.addExact(value);
  return redactor;
}
