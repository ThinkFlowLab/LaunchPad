import { randomBytes } from 'node:crypto';
import type { Store } from '../storage/database.js';
import { ExternalBindings, revokeIdentity, type ExternalSubject, type VerifiedExternalProof } from '../identity/bindings.js';
import { assertCurrent, resolveActor, type ActorContext } from '../identity/authorization.js';
import { digest, fail, HttpError, randomId, type Json } from '../core/security.js';
import type { ChannelEvent } from './types.js';
import { applicationTenants, applicationVisible } from './applications.js';
import { channelGet, channelRun, channelTransaction } from './repo.js';

/** Unambiguous Base32 alphabet (32 chars: excludes 0/O/1/I) giving 40 bits of entropy for 8-char codes. */
export const BINDING_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const BINDING_CODE_LENGTH = 8;
export const BINDING_CODE_TTL_MS = 5 * 60_000;
export const BINDING_RATE_LIMIT_WINDOW_MS = 5 * 60_000;
export const BINDING_RATE_LIMIT_MAX_FAILURES = 5;
const BINDING_RATE_LIMIT_MAX_BUCKETS = 10_000;

/** Normalizes user input (case-insensitive, ignoring spaces and hyphens) to an 8-char canonical Base32 code, or null. */
export function normalizeBindingCode(raw: string): string | null {
  const cleaned = raw.replace(/[\s\-－—]+/g, '').toUpperCase();
  if (cleaned.length !== BINDING_CODE_LENGTH) return null;
  for (let i = 0; i < cleaned.length; i++) {
    if (!BINDING_CODE_ALPHABET.includes(cleaned[i]!)) return null;
  }
  return cleaned;
}

/** Formats an 8-char canonical code as XXXX-XXXX for display. */
export function formatBindingCode(canonical: string): string {
  return `${canonical.slice(0, 4)}-${canonical.slice(4)}`;
}

function generateBindingCode(): { canonical: string; formatted: string } {
  const bytes = randomBytes(BINDING_CODE_LENGTH);
  let canonical = '';
  for (let i = 0; i < BINDING_CODE_LENGTH; i++) {
    // 32 divides 256 evenly, so masking with 31 is completely uniform without modulo bias.
    canonical += BINDING_CODE_ALPHABET[bytes[i]! & 31]!;
  }
  return { canonical, formatted: formatBindingCode(canonical) };
}

export const externalSubject = (e: ChannelEvent): ExternalSubject => ({ provider: e.provider, host: 'open.feishu.cn',
  connector: e.connector_id + ':' + e.app_id, external_tenant: e.actor_tenant, external_actor: e.actor_id });
/** The platform account the sender of a Feishu message linked (an active, unexpired identity), or null. */
export function feishuPrincipal(store: Store, e: ChannelEvent): string | null {
  const identity = store.directory.identityOf(externalSubject(e));
  return identity?.status === 'active' && (identity.expires_at === null || identity.expires_at > Date.now()) ? identity.principal_id : null;
}

export class ChannelBindings {
  readonly identities: ExternalBindings;
  private readonly proofs = new WeakMap<object, VerifiedExternalProof>();
  private readonly sources = new WeakMap<VerifiedExternalProof, ChannelEvent>();
  private readonly redeemFailures = new Map<string, number[]>();
  /** `source` checks that an event's connection and chat are still current; it reads PostgreSQL. */
  constructor(readonly store: Store, private readonly source: (e: ChannelEvent) => unknown, private readonly clock: () => number = () => Date.now()) {
    this.identities = new ExternalBindings(store, async credential => credential && typeof credential === 'object' ? this.proofs.get(credential) ?? null : null,
      async proof => {
        const event = this.sources.get(proof); if (!event) return fail(403, 'binding_proof_mismatch');
        await this.source(event);
      });
  }
  /** A proof of the event's sender. The caller has checked the event's source (`await this.source(e)`). */
  credential(e: ChannelEvent, challenge = '', expires = this.clock() + 60_000): object {
    const credential = {};
    const proof = { ...externalSubject(e), proof_id: e.connector_id + ':' + e.event_id, challenge, expires_at: expires };
    this.proofs.set(credential, proof); this.sources.set(proof, e);
    return credential;
  }
  private rateLimitKey(e: ChannelEvent): string {
    return `${e.connector_id}\0${e.actor_tenant}\0${e.actor_id}`;
  }
  private pruneRateLimits(now: number): void {
    const cutoff = now - BINDING_RATE_LIMIT_WINDOW_MS;
    for (const [key, times] of this.redeemFailures) {
      const kept = times.filter(ts => ts > cutoff);
      if (kept.length) this.redeemFailures.set(key, kept);
      else this.redeemFailures.delete(key);
    }
  }
  private assertNotRateLimited(e: ChannelEvent): void {
    const now = this.clock(), cutoff = now - BINDING_RATE_LIMIT_WINDOW_MS;
    const key = this.rateLimitKey(e);
    const recent = (this.redeemFailures.get(key) ?? []).filter(ts => ts > cutoff);
    if (recent.length) this.redeemFailures.set(key, recent);
    else this.redeemFailures.delete(key);
    if (recent.length >= BINDING_RATE_LIMIT_MAX_FAILURES) fail(429, 'binding_rate_limited');
  }
  private recordRedeemFailure(e: ChannelEvent): void {
    const now = this.clock(), cutoff = now - BINDING_RATE_LIMIT_WINDOW_MS;
    if (this.redeemFailures.size >= BINDING_RATE_LIMIT_MAX_BUCKETS) this.pruneRateLimits(now);
    const key = this.rateLimitKey(e);
    const recent = (this.redeemFailures.get(key) ?? []).filter(ts => ts > cutoff);
    recent.push(now);
    this.redeemFailures.delete(key);
    while (this.redeemFailures.size >= BINDING_RATE_LIMIT_MAX_BUCKETS) {
      const oldest = this.redeemFailures.keys().next().value;
      if (oldest === undefined) break;
      this.redeemFailures.delete(oldest);
    }
    this.redeemFailures.set(key, recent);
  }
  private clearRedeemFailures(e: ChannelEvent): void {
    this.redeemFailures.delete(this.rateLimitKey(e));
  }
  // Single console-issued 8-char short-code flow: the web session, the chosen bot and a one-time short code are recorded
  // together. The private-chat message carrying that code completes the binding in one step.
  async issue(connectorId: string, sessionRef: string): Promise<{ request_id: string; code: string; expires_at: number }> {
    const connector = (await channelGet(this.store, 'SELECT * FROM channel_connectors WHERE id=? AND enabled=1', connectorId));
    if (!connector) return fail(404, 'channel_connector_not_found');
    const actor = resolveActor(this.store, sessionRef);
    await this.assertVisible(connectorId, actor.principal_id);
    const now = this.clock(), expires = now + BINDING_CODE_TTL_MS;
    for (let attempt = 0; attempt < 3; attempt++) {
      const challenge = randomId(), { canonical, formatted } = generateBindingCode(), hash = digest(challenge);
      const placeholder: ChannelEvent = { provider: 'feishu', connector_id: connectorId, connector_revision: Number(connector.revision), app_id: connector.app_id,
        installation_tenant: connector.installation_tenant, actor_tenant: '', actor_id: '', chat_id: '', chat_type: 'p2p',
        message_id: '', event_id: 'console:' + challenge, thread_id: '', created_at: now, kind: 'message', content: '' };
      try {
        await channelTransaction(this.store, async () => {
          // One account has at most one usable code per bot: issuing a new one retires every earlier unused code.
          await channelRun(this.store, 'UPDATE channel_bind_requests SET superseded_at=? WHERE principal_id=? AND connector_id=? AND code_hash IS NOT NULL' +
            ' AND consumed_at IS NULL AND superseded_at IS NULL', now, actor.principal_id, connectorId);
          await channelRun(this.store, 'INSERT INTO channel_bind_requests(challenge_hash,connector_id,subject,expires_at,code_hash,principal_id,session_ref) VALUES(?,?,?,?,?,?,?)',
            hash, connectorId, this.store.secrets.seal(placeholder, 'channel-bind:' + hash), expires, digest(canonical), actor.principal_id,
            this.store.secrets.seal({ value: sessionRef }, 'channel-session:' + hash));
        });
        return { request_id: hash, code: formatted, expires_at: expires };
      } catch (error) {
        if ((error as { code?: string })?.code === '23505' && attempt < 2) continue;
        throw error;
      }
    }
    return fail(500, 'binding_code_generation_failed');
  }
  async requestStatus(id: string, sessionRef: string): Promise<Json> {
    const actor = resolveActor(this.store, sessionRef);
    const row = (await channelGet(this.store, 'SELECT * FROM channel_bind_requests WHERE challenge_hash=? AND principal_id=?', id, actor.principal_id));
    if (!row || !row.code_hash) return fail(404, 'binding_request_not_found');
    await this.assertVisible(row.connector_id, actor.principal_id);
    const result = { request_id: id, expires_at: Number(row.expires_at) };
    // The identity transaction may have committed before the channel receipt was updated or the process restarted.
    let identityId = row.identity_id;
    if (!identityId && row.binding_ref) {
      const binding = this.store.secrets.open(row.binding_ref, 'channel-challenge:' + row.challenge_hash);
      // Bind challenges are kept only in PostgreSQL.
      const [challenge] = await this.store.pg.sql`SELECT identity_id FROM bind_challenges
        WHERE challenge_hash = ${digest(String(binding.challenge))} AND principal_id = ${actor.principal_id}`;
      identityId = challenge?.identity_id;
    }
    if (identityId) {
      const identity = this.store.directory.identity(String(identityId));
      if (!identity || identity.principal_id !== actor.principal_id || identity.status !== 'active') return { ...result, state: 'revoked' };
      return { ...result, state: 'completed', identity_id: identity.id };
    }
    if (row.superseded_at) return { ...result, state: 'superseded' };
    if (Number(row.expires_at) <= this.clock()) return { ...result, state: 'expired' };
    const connector = (await channelGet(this.store, 'SELECT app_id,installation_tenant,enabled,revision FROM channel_connectors WHERE id=?', row.connector_id));
    const issued = this.store.secrets.open(row.subject, 'channel-bind:' + row.challenge_hash);
    if (!connector?.enabled || connector.app_id !== issued.app_id || connector.installation_tenant !== issued.installation_tenant
      || issued.connector_revision && Number(connector.revision) !== issued.connector_revision)
      return { ...result, state: 'invalidated' };
    if (!row.session_ref) return { ...result, state: 'invalidated' };
    try {
      const original = resolveActor(this.store, String(this.store.secrets.open(row.session_ref, 'channel-session:' + row.challenge_hash).value));
      if (original.principal_id !== actor.principal_id) return { ...result, state: 'invalidated' };
    } catch (error) {
      if ([401, 403].includes(Number((error as { status?: number }).status))) return { ...result, state: 'invalidated' };
      throw error;
    }
    return { ...result, state: row.consumed_at || row.confirmation_hash ? 'processing' : 'pending' };
  }
  // The private-chat message carrying the 8-char code is the proof: it replaces the placeholder subject before the proof
  // is minted, then consumes and binds atomically so a replayed code cannot bind twice.
  async redeem(code: string, e: ChannelEvent): Promise<{ identity_id: string; principal_id: string }> {
    if (e.chat_type !== 'p2p') return fail(403, 'binding_private_chat_required');
    // Check rate limit before any DB query so a brute-forcer gets zero oracle signal once limited.
    this.assertNotRateLimited(e);
    const canonical = normalizeBindingCode(code);
    if (!canonical) {
      this.recordRedeemFailure(e);
      return fail(403, 'binding_code_invalid');
    }
    const now = this.clock();
    const row = (await channelGet(this.store, 'SELECT * FROM channel_bind_requests WHERE code_hash=?', digest(canonical)));
    if (!row) {
      this.recordRedeemFailure(e);
      return fail(403, 'binding_code_invalid');
    }
    if (row.connector_id !== e.connector_id) {
      this.recordRedeemFailure(e);
      // Report binding_wrong_connector only for an active, unconsumed request on another enabled connector.
      // Never disclose a private organization's name or organization-scoped bot name.
      if (!row.consumed_at && !row.superseded_at && Number(row.expires_at) > now && row.principal_id && row.session_ref && !row.binding_ref && !row.confirmation_hash) {
        const target = await channelGet(this.store, 'SELECT id,app_id,installation_tenant,app_name,owner_tenant,owner_tenants,enabled,revision FROM channel_connectors WHERE id=?', row.connector_id);
        const targetIssued = this.store.secrets.open(row.subject, 'channel-bind:' + row.challenge_hash);
        if (target?.enabled === 1 && target.app_id === targetIssued.app_id && target.installation_tenant === targetIssued.installation_tenant
          && (!targetIssued.connector_revision || Number(target.revision) === Number(targetIssued.connector_revision))) {
          const targetTenants = applicationTenants(target);
          const detail: Json = {
            current_connector_id: e.connector_id,
            ...(!targetTenants.length && target.app_name ? { target_app_name: String(target.app_name) } : {}),
          };
          return fail(403, 'binding_wrong_connector', undefined, detail);
        }
      }
      return fail(403, 'binding_code_invalid');
    }
    if (row.consumed_at) { this.recordRedeemFailure(e); return fail(409, 'binding_replayed'); }
    if (row.superseded_at) { this.recordRedeemFailure(e); return fail(409, 'binding_superseded'); }
    if (Number(row.expires_at) <= now) { this.recordRedeemFailure(e); return fail(410, 'binding_expired'); }
    if (!row.principal_id || !row.session_ref) { this.recordRedeemFailure(e); return fail(403, 'binding_code_invalid'); }
    if (row.binding_ref || row.confirmation_hash) { this.recordRedeemFailure(e); return fail(409, 'binding_replayed'); }
    await this.source(e);
    const issued = this.store.secrets.open(row.subject, 'channel-bind:' + row.challenge_hash);
    if (issued.app_id !== e.app_id || issued.installation_tenant !== e.installation_tenant
      || issued.connector_revision && issued.connector_revision !== e.connector_revision) {
      this.recordRedeemFailure(e);
      return fail(403, 'binding_code_invalid');
    }
    const sessionRef = String(this.store.secrets.open(row.session_ref, 'channel-session:' + row.challenge_hash).value);
    let actor: ActorContext;
    try { actor = resolveActor(this.store, sessionRef); }
    catch (error) {
      if (error instanceof HttpError && error.code === 'login_required') return fail(403, 'binding_session_changed');
      throw error;
    }
    if (actor.principal_id !== row.principal_id) return fail(403, 'binding_session_changed');
    await this.assertVisible(row.connector_id, actor.principal_id);
    const claim = digest(randomId()), confirm = randomId(), confirmation = digest(confirm);
    // Claim and save the sender before the first await: a second sender must not replace the first one's proof.
    if ((await channelRun(this.store, 'UPDATE channel_bind_requests SET subject=?,confirmation_hash=? WHERE challenge_hash=? AND consumed_at IS NULL' +
      ' AND binding_ref IS NULL AND confirmation_hash IS NULL AND superseded_at IS NULL AND expires_at>?',
      this.store.secrets.seal(e, 'channel-bind:' + row.challenge_hash), claim, row.challenge_hash, now)).changes !== 1) fail(409, 'binding_replayed');
    try {
      let binding: { challenge: string; expires_at: number };
      try {
        binding = await this.identities.beginVerifiedExternalBinding(sessionRef, this.credential(e, '', Number(row.expires_at)));
      } catch (error) {
        if (error instanceof HttpError && error.code === 'login_required') fail(403, 'binding_session_changed');
        throw error;
      }
      await channelTransaction(this.store, async () => {
        const current = (await channelGet(this.store, 'SELECT * FROM channel_bind_requests WHERE challenge_hash=? FOR UPDATE', row.challenge_hash))!;
        if (current.superseded_at) fail(409, 'binding_superseded');
        if (current.consumed_at || current.binding_ref || current.confirmation_hash !== claim || Number(current.expires_at) <= this.clock()) fail(409, 'binding_replayed');
        assertCurrent(actor);
        await this.assertVisible(row.connector_id, actor.principal_id);
        await channelRun(this.store, 'UPDATE channel_bind_requests SET binding_ref=?,confirmation_hash=? WHERE challenge_hash=?',
          this.store.secrets.seal({ ...binding, confirmation: confirm }, 'channel-challenge:' + row.challenge_hash), confirmation, row.challenge_hash);
      });
      const result = await this.completeRedemption(e, confirm);
      this.clearRedeemFailures(e);
      return result;
    } catch (error) {
      await channelRun(this.store, 'UPDATE channel_bind_requests SET superseded_at=coalesce(superseded_at,?) WHERE challenge_hash=? AND identity_id IS NULL' +
        ' AND confirmation_hash IN (?,?)', this.clock(), row.challenge_hash, claim, confirmation);
      throw error;
    }
  }
  /** Only people who may see an organization's app bind through it (#424); a platform-wide app is open to every account. */
  private async assertVisible(connector: string, principal: string): Promise<void> {
    const app = (await channelGet(this.store, 'SELECT * FROM channel_connectors WHERE id=?', connector));
    if (app && !applicationVisible(this.store, principal, app)) fail(403, 'channel_application_forbidden');
  }
  private async completeRedemption(e: ChannelEvent, confirmation: string): Promise<{ identity_id: string; principal_id: string }> {
    const row = (await channelGet(this.store, 'SELECT * FROM channel_bind_requests WHERE confirmation_hash=?', digest(confirmation)));
    if (!row) return fail(403, 'binding_code_invalid');
    if (row.consumed_at) return fail(409, 'binding_replayed');
    if (Number(row.expires_at) <= this.clock()) return fail(410, 'binding_expired');
    const original = this.store.secrets.open(row.subject, 'channel-bind:' + row.challenge_hash) as unknown as ChannelEvent;
    if (e.chat_type !== 'p2p' || ['connector_id', 'app_id', 'installation_tenant', 'actor_tenant', 'actor_id', 'chat_id', 'thread_id'].some(k => e[k as keyof ChannelEvent] !== original[k as keyof ChannelEvent]))
      return fail(403, 'binding_code_invalid');
    const session = String(this.store.secrets.open(row.session_ref, 'channel-session:' + row.challenge_hash).value);
    const binding = this.store.secrets.open(row.binding_ref, 'channel-challenge:' + row.challenge_hash);
    // Consume before the asynchronous proof verifier: parallel/replayed confirmations cannot both commit.
    if ((await channelRun(this.store, 'UPDATE channel_bind_requests SET consumed_at=? WHERE challenge_hash=? AND consumed_at IS NULL', this.clock(), row.challenge_hash)).changes !== 1) fail(409, 'binding_replayed');
    await this.source(e);
    let result: { identity_id: string; principal_id: string };
    try {
      result = await this.identities.completeExternalBinding(session, String(binding.challenge), this.credential(e, String(binding.challenge), Number(row.expires_at)));
    } catch (error) {
      if (error instanceof HttpError && error.code === 'login_required') return fail(403, 'binding_session_changed');
      throw error;
    }
    await channelRun(this.store, 'UPDATE channel_bind_requests SET identity_id=?,session_ref=NULL,binding_ref=NULL WHERE challenge_hash=?', result.identity_id, row.challenge_hash);
    return result;
  }
  async unlink(e: ChannelEvent): Promise<void> {
    if (e.chat_type !== 'p2p') fail(403, 'binding_private_chat_required');
    await this.source(e);
    const principal = await this.identities.resolveExternalPrincipal(this.credential(e));
    if (!principal) return fail(403, 'external_binding_required');
    const s = externalSubject(e), row = this.store.directory.identityOf(s)!;
    await revokeIdentity(this.store, principal, row.id);
  }
}
