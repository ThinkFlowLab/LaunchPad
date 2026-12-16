import type { Store } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { digest, fail, randomId, type Json } from '../core/security.js';
import { accountRef, InstallationArchive, installationRef, numericId, queueInstallationSync, type InstallationIdentity } from './archive.js';

/** Browser return path after GitHub App setup. The HTTP handler 303s here instead of leaving the person on a JSON page. */
export function githubSetupReturnPath(status: string): string {
  return `/?github_setup=${encodeURIComponent(status)}#/identity`;
}

/** Browser return path when GitHub App setup callback fails validation or authorization. */
export function githubSetupErrorReturnPath(code: string): string {
  return `/?setup_error=${encodeURIComponent(code)}#/identity`;
}

/**
 * Classifies a browser return to `/onboarding/github/setup` that carries no `state` parameter
 * (for example when installed directly from GitHub's App page or organization settings).
 * Never binds identity, mutates setup state, queues synchronization, or discloses installation details.
 */
export function untrackedGithubSetupStatus(installationId: string, action: string): string | null {
  if (!['install', 'update', 'request'].includes(action)) return null;
  if (action === 'request') return 'untracked_request';
  return numericId(installationId) ? 'untracked' : null;
}

// The identity module seals the session reference with a random IV, so the same session bound twice compares by the
// digest of the session itself. A plain reference (a test's) is its own session.
function sessionDigest(store: Store, reference: string): string {
  let session = reference;
  if (reference.includes('.')) try { session = String(store.secrets.open(reference, 'installation-identity-session').session_ref); } catch { /* compared as given */ }
  return digest(session);
}

// This service correlates an opaque OAuth/session reference. It does not implement OAuth or assign console roles.
// Its states live in PostgreSQL (`installation_setup_states`); the syncer removes those expired for a day.
export class InstallationSetup {
  readonly archive: InstallationArchive;
  constructor(readonly store: Store, identity?: InstallationIdentity) { this.archive = new InstallationArchive(store, identity); }
  async begin(accountId: string, expectedTargetId: string | null = null): Promise<{ state: string; expires_in: number }> {
    const [account] = await this.store.pg.sql`SELECT id, scope_owner_id FROM accounts WHERE id = ${accountId} AND type = 'github_app'`;
    if (!account) return fail(404, 'account_not_found');
    if (expectedTargetId !== null && !numericId(expectedTargetId)) return fail(400, 'invalid_installation_target');
    if (account.scope_owner_id) {
      const scopedOwner = String(account.scope_owner_id);
      if (expectedTargetId !== null && expectedTargetId !== scopedOwner) return fail(403, 'account_scope_mismatch');
      expectedTargetId = scopedOwner;
    }
    const state = randomId();
    await this.store.pg.sql`INSERT INTO installation_setup_states (state_hash, account_id, expected_target_id, expires_at)
      VALUES (${digest(state)}, ${accountId}, ${expectedTargetId}, now() + interval '30 minutes')`;
    return { state, expires_in: 1800 };
  }
  // Trusted identity-module entry point, after validating its own OAuth state. Never accepts a user ID from HTTP input.
  async bindIdentity(state: string, identitySessionRef: string): Promise<void> {
    if (!identitySessionRef) return fail(409, 'installation_identity_conflict');
    const hash = sessionDigest(this.store, identitySessionRef);
    await this.store.pg.transaction(async sql => {
      const row = await this.state(sql, state, true);
      if (row.identity_session_hash && row.identity_session_hash !== hash) return fail(409, 'installation_identity_conflict');
      await sql`UPDATE installation_setup_states SET identity_session = ${identitySessionRef}, identity_session_hash = ${hash} WHERE state_hash = ${digest(state)}`;
    });
  }
  private async state(sql: Queryable, state: string, lock = false) {
    if (!/^[a-f0-9]{48}$/.test(state)) return fail(400, 'invalid_installation_state');
    const [row] = await sql`SELECT * FROM installation_setup_states WHERE state_hash = ${digest(state)} AND expires_at > now() ${lock ? sql`FOR UPDATE` : sql``}`;
    if (!row) return fail(400, 'invalid_installation_state');
    return row;
  }
  async callback(state: string, installationId: string, action: string): Promise<Json> {
    await this.store.pg.transaction(async sql => {
      const row = await this.state(sql, state, true);
      if (!['install', 'update', 'request'].includes(action)) return fail(400, 'invalid_setup_action');
      if (action !== 'request' && !numericId(installationId)) return fail(400, 'invalid_installation_id');
      if (row.installation_id && row.installation_id !== installationId) return fail(409, 'installation_callback_conflict');
      await sql`UPDATE installation_setup_states SET installation_id = ${action === 'request' ? row.installation_id : installationId}, setup_action = ${action}
        WHERE state_hash = ${digest(state)}`;
    });
    return this.resume(state);
  }
  async resume(state: string): Promise<Json> {
    const row = await this.state(this.store.pg.sql, state);
    if (!row.identity_session) return { contract_version: 1, status: 'waiting_identity' };
    if (!row.installation_id) return { contract_version: 1, status: row.setup_action === 'request' ? 'waiting_approval' : 'waiting_setup' };
    const [account] = await this.store.pg.sql`SELECT app_id, scope_owner_id FROM accounts WHERE id = ${row.account_id}`;
    if (!account) return { contract_version: 1, status: 'waiting_configuration' };
    const ref = accountRef(account, row.installation_id);
    // Verifying a session's current relationship precedes any projection/scope disclosure or synchronization request.
    const access = await this.archive.identity?.verifyInstallation(row.identity_session, ref);
    if (!access || !numericId(access.github_user_id) || !numericId(access.target_id)) return fail(403, 'installation_forbidden');
    if (row.expected_target_id && row.expected_target_id !== access.target_id) return fail(403, 'installation_forbidden');
    if (account.scope_owner_id && String(account.scope_owner_id) !== access.target_id) return fail(403, 'installation_forbidden');
    const [projection] = await this.store.pg.sql`SELECT target_id, completeness, status, scope_pending FROM github_installations WHERE ref = ${installationRef(ref)}`;
    if (projection?.target_id && projection.target_id !== access.target_id) return fail(403, 'installation_forbidden');
    if (!projection || projection.completeness !== 'complete') {
      // Repeated callbacks attach to the same durable work rather than advancing its generation indefinitely.
      await this.store.pg.transaction(async sql => {
        const [job] = await sql`SELECT state FROM account_syncs WHERE account_id = ${row.account_id} FOR UPDATE`;
        if (!job || job.state === 'idle') await queueInstallationSync(sql, row.account_id);
      });
      return { contract_version: 1, status: 'waiting_sync' };
    }
    return { contract_version: 1, status: projection.status === 'active' && !projection.scope_pending ? 'ready' : 'access_revoked' };
  }
}
