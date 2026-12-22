import type { Store } from '../storage/database.js';
import { digest, fail, randomId } from '../core/security.js';
import type { Queryable } from '../db/database.js';
import { invalidate, listEffectiveScopes, resolveActor, resolvePrincipalActor, restrictActor, type ActorContext } from './authorization.js';

export interface ExternalSubject { provider: string; host: string; connector: string; external_tenant: string; external_actor: string }
export interface VerifiedExternalProof extends ExternalSubject { proof_id: string; challenge: string; expires_at: number }
export type ProofVerifier = (credential: unknown) => Promise<VerifiedExternalProof | null>;
const subjectKeys = ['provider', 'host', 'connector', 'external_tenant', 'external_actor'] as const;
const valid = (subject: ExternalSubject) => subjectKeys.every(k => typeof subject[k] === 'string' && subject[k].length <= 256) && !!subject.provider && !!subject.host && !!subject.external_actor &&
  (subject.provider !== 'github' || subject.host === 'github.com' && !subject.connector && !subject.external_tenant && /^[1-9]\d*$/.test(subject.external_actor));

/** Serializes concurrent login/bind transactions targeting the same external subject inside PostgreSQL. */
export async function lockExternalSubject(sql: Queryable, subject: ExternalSubject): Promise<void> {
  const key = 'external-identity:' + JSON.stringify(subjectKeys.map(k => subject[k]));
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

/**
 * Locks the session's row FOR SHARE in the caller's transaction: a binding commits only while its session lasts, and a
 * sign-out (from any process) waits for it or ends it first.
 */
async function lockSession(sql: Queryable, sessionRef: string): Promise<void> {
  if (!(await sql`SELECT 1 FROM sessions WHERE token_hash = ${digest(sessionRef)} AND expires_at > now() FOR SHARE`).length) fail(401, 'login_required');
}

// A connector supplies its verifier in trusted server code. No HTTP endpoint accepts a self-asserted proof.
export class ExternalBindings {
  constructor(readonly store: Store, private readonly verify: ProofVerifier, private readonly assertProof: (proof: VerifiedExternalProof) => void | Promise<void> = () => {}) {}
  // Association can precede project authorization. This never creates a scoped_grant.
  async beginVerifiedExternalBinding(sessionRef: string, credential: unknown): Promise<{ challenge: string; expires_at: number }> {
    const actor = resolveActor(this.store, sessionRef, { channel: 'api' }), proof = await this.verify(credential);
    if (!proof || !valid(proof) || !proof.proof_id || proof.expires_at <= Date.now()) return fail(403, 'binding_proof_mismatch');
    await this.assertProof(proof);
    const challenge = randomId(), expires = Math.min(proof.expires_at, Date.now() + 5 * 60_000);
    await this.store.pg.transaction(async sql => {
      await lockSession(sql, sessionRef);
      await sql`INSERT INTO bind_challenges (challenge_hash, principal_id, session_hash, tenant_id, provider, host, connector, external_tenant,
        external_actor, expires_at, verified_origin) VALUES (${digest(challenge)}, ${actor.principal_id}, ${digest(sessionRef)}, ${actor.tenant_id ?? ''},
        ${proof.provider}, ${proof.host}, ${proof.connector}, ${proof.external_tenant}, ${proof.external_actor}, ${new Date(expires)}, true)`;
    });
    return { challenge, expires_at: expires };
  }
  async beginExternalBinding(sessionRef: string, subject: ExternalSubject): Promise<{ challenge: string; expires_at: number }> {
    const actor = resolveActor(this.store, sessionRef, { channel: 'api' });
    if (!actor.tenant_id) return fail(400, 'tenant_selection_required');
    if (!listEffectiveScopes(this.store, actor.principal_id).some(g => g.state === 'active' && (g.scope === 'platform' || g.tenant_id === actor.tenant_id))) return fail(403, 'tenant_forbidden');
    if (!valid(subject)) return fail(400, 'invalid_external_subject');
    const challenge = randomId(), expires = Date.now() + 5 * 60_000;
    await this.store.pg.sql`INSERT INTO bind_challenges (challenge_hash, principal_id, session_hash, tenant_id, provider, host, connector, external_tenant,
      external_actor, expires_at) VALUES (${digest(challenge)}, ${actor.principal_id}, ${digest(sessionRef)}, ${actor.tenant_id}, ${subject.provider},
      ${subject.host}, ${subject.connector}, ${subject.external_tenant}, ${subject.external_actor}, ${new Date(expires)})`;
    return { challenge, expires_at: expires };
  }
  async completeExternalBinding(sessionRef: string, challenge: string, credential: unknown): Promise<{ identity_id: string; principal_id: string }> {
    const actor = resolveActor(this.store, sessionRef, { channel: 'api' }), proof = await this.verify(credential);
    const current = resolveActor(this.store, sessionRef, { channel: 'api' });
    if (current.principal_id !== actor.principal_id || current.tenant_id !== actor.tenant_id) return fail(403, 'binding_context_mismatch');
    // Read from the identity directory before the transaction: whether the session's principal works in the challenge's tenant.
    const outsideTenant = !listEffectiveScopes(this.store, current.principal_id).some(g => g.state === 'active' && (g.scope === 'platform' || g.tenant_id === current.tenant_id));
    this.store.checkAuthorization();
    const bound = await this.store.pg.transaction(async sql => {
      await lockSession(sql, sessionRef);
      // The challenge row lock orders two completions of one challenge: the later one sees the first one's identity.
      const [row] = await sql`SELECT * FROM bind_challenges WHERE challenge_hash = ${digest(challenge)} FOR UPDATE`;
      if (!row || row.session_hash !== digest(sessionRef) || row.principal_id !== actor.principal_id || row.tenant_id !== (actor.tenant_id ?? '')) return fail(403, 'binding_context_mismatch');
      if (!row.verified_origin && outsideTenant) return fail(403, 'tenant_forbidden');
      if (!proof || !valid(proof) || !proof.proof_id || proof.challenge !== challenge || proof.expires_at <= Date.now() ||
        subjectKeys.some(k => row[k] !== proof[k])) return fail(403, 'binding_proof_mismatch');
      await this.assertProof(proof);
      if (row.identity_id) {
        const [identity] = await sql`SELECT * FROM external_identities WHERE id = ${row.identity_id} AND status = 'active'`;
        if (!identity || row.proof_id !== proof.proof_id) return fail(409, 'binding_replayed');
        return { identity_id: String(identity.id), principal_id: String(identity.principal_id), created: false };
      }
      if (row.expires_at.getTime() <= Date.now()) return fail(410, 'binding_expired');
      if ((await sql`SELECT 1 FROM bind_challenges WHERE provider = ${proof.provider} AND connector = ${proof.connector} AND proof_id = ${proof.proof_id}`).length) return fail(409, 'binding_replayed');
      await lockExternalSubject(sql, proof);
      const [previous] = await sql`SELECT * FROM external_identities WHERE provider = ${proof.provider} AND host = ${proof.host} AND connector = ${proof.connector}
        AND external_tenant = ${proof.external_tenant} AND external_actor = ${proof.external_actor} AND status <> 'revoked' FOR UPDATE`;
      // Only a live (non-revoked) mapping blocks another principal from binding the same external actor.
      if (previous && previous.principal_id !== actor.principal_id) return fail(409, 'external_identity_conflict');
      const id = previous ? String(previous.id) : randomId();
      if (previous) await sql`UPDATE external_identities SET status = 'active', verified_at = now() WHERE id = ${id}`;
      else await sql`INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
        VALUES (${id}, ${actor.principal_id}, ${proof.provider}, ${proof.host}, ${proof.connector}, ${proof.external_tenant}, ${proof.external_actor},
          ${proof.external_actor}, 'active', now())`;
      // proof_id is unique: of two challenges completed with one proof, the later fails here and rolls back.
      try {
        await sql.savepoint(sp => sp`UPDATE bind_challenges SET identity_id = ${id}, proof_id = ${proof.proof_id} WHERE challenge_hash = ${digest(challenge)} AND identity_id IS NULL`);
      } catch (error) {
        if ((error as { code?: string })?.code === '23505') return fail(409, 'binding_replayed');
        throw error;
      }
      await this.store.changes.changed('external_identities');
      return { identity_id: id, principal_id: actor.principal_id, created: true };
    });
    // A new binding adds a way in; it removes nothing, so the authorization revision stays (#521).
    if (bound.created) this.store.audit(actor.principal_id, 'identity.bound', bound.identity_id);
    return { identity_id: bound.identity_id, principal_id: bound.principal_id };
  }
  async revokeExternalBinding(sessionRef: string, identityId: string): Promise<void> {
    const actor = resolveActor(this.store, sessionRef);
    await revokeIdentity(this.store, actor.principal_id, identityId);
  }
  async resolveExternalPrincipal(credential: unknown): Promise<string | null> {
    const proof = await this.verify(credential);
    if (!proof || !valid(proof) || !proof.proof_id || proof.expires_at <= Date.now()) return null;
    await this.assertProof(proof);
    const identity = this.store.directory.identityOf(proof);
    return identity?.status === 'active' && this.store.directory.principal(identity.principal_id)?.active ? identity.principal_id : null;
  }
  async resolveExternalActor(credential: unknown, tenant: string | null, project: string | undefined, guard: () => void): Promise<ActorContext> {
    const proof = await this.verify(credential), principal = await this.resolveExternalPrincipal(credential);
    if (!proof || !principal) return fail(403, 'external_binding_required');
    const actor = resolvePrincipalActor(this.store, principal, tenant, project, 'im');
    return restrictActor(actor, () => {
      guard();
      const identity = this.store.directory.identityOf(proof);
      if (identity?.principal_id !== principal || identity.status !== 'active') fail(403, 'external_binding_required');
    });
  }
}
/** Revokes an external identity: its sessions end, a GitHub one's derived grants with it, and the principal lost authority. */
export async function revokeIdentity(store: Store, principal: string, id: string): Promise<void> {
  store.checkAuthorization();
  const revoked = await store.pg.transaction(async sql => {
    const [row] = await sql`SELECT * FROM external_identities WHERE id = ${id} AND principal_id = ${principal} FOR UPDATE`;
    if (!row) return fail(404, 'identity_not_found');
    if (row.status === 'revoked') return false;
    await revokeIdentityRows(sql, principal, row);
    await store.changes.changed('external_identities', 'scoped_grants', 'sessions');
    await invalidate(store, principal);
    return true;
  });
  if (revoked) store.auditCommitted(principal, 'identity.revoked', id);
}
/** The rows `revokeIdentity` changes, in the caller's transaction, for a row read with FOR UPDATE. */
export async function revokeIdentityRows(sql: Queryable, principal: string, row: Record<string, unknown>): Promise<void> {
  const id = String(row.id);
  await sql`UPDATE external_identities SET status = 'revoked', credentials = NULL WHERE id = ${id}`;
  if (row.provider === 'github') {
    await sql`UPDATE scoped_grants SET revoked_at = now() WHERE principal_id = ${principal} AND source = 'github_derived' AND revoked_at IS NULL`;
    const actorId = typeof row.external_actor === 'string' ? row.external_actor : String(row.external_actor ?? '');
    await sql`UPDATE personal_github_delegations
      SET status = 'revoked', credentials = NULL, revoked_at = now(), updated_at = now()
      WHERE principal_id = ${principal}
        AND status <> 'revoked'
        AND (identity_id = ${id} OR (${actorId} <> '' AND github_user_id = ${actorId}))`;
  }
  await sql`DELETE FROM sessions WHERE identity_id = ${id}`;
}
export const beginExternalBinding = (service: ExternalBindings, ...args: Parameters<ExternalBindings['beginExternalBinding']>) => service.beginExternalBinding(...args);
export const completeExternalBinding = (service: ExternalBindings, ...args: Parameters<ExternalBindings['completeExternalBinding']>) => service.completeExternalBinding(...args);
export const revokeExternalBinding = (service: ExternalBindings, ...args: Parameters<ExternalBindings['revokeExternalBinding']>) => service.revokeExternalBinding(...args);
export const resolveExternalPrincipal = (service: ExternalBindings, ...args: Parameters<ExternalBindings['resolveExternalPrincipal']>) => service.resolveExternalPrincipal(...args);
