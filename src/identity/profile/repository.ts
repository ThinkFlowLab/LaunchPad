import type { Queryable } from '../../db/database.js';
import type { Store } from '../../storage/database.js';
import { fail, HttpError } from '../../core/security.js';
import { parseProfile, type UserProfileV1 } from './schema.js';

export const profileScope = (userId: string) => `user-profile:${userId}`;

/** Current display name of a person: their GitHub identity, local username, or a short account fallback. */
export function profileDisplayName(store: Store, userId: string): string {
  const identities = store.directory.identities(userId).filter(i => i.provider === 'github' && i.host === 'github.com' && i.status !== 'revoked');
  const rank = (status: string) => status === 'active' ? 0 : status === 'pending_verification' ? 1 : 2;
  identities.sort((a, b) => rank(a.status) - rank(b.status) || b.verified_at - a.verified_at);
  const github = identities[0]?.display_name;
  if (github) return String(github);
  const user = store.directory.user(userId);
  if (user?.username && !String(user.username).startsWith('github:')) return String(user.username);
  return `账号 #${String(userId).slice(0, 8)}`;
}

export interface StoredProfile {
  revision: bigint;
  privacyEpoch: bigint;
  profile: UserProfileV1;
  hasProfile: boolean;
  updatedAt: Date | null;
}

/** Reads and opens a user's profile. Any decryption or storage failure is fail-closed as profile_unavailable. */
export async function loadStoredProfile(store: Store, sql: Queryable, userId: string): Promise<StoredProfile> {
  try {
    const [row] = await sql`SELECT revision, profile_sealed, privacy_epoch, updated_at FROM user_profiles WHERE user_id=${userId}`;
    if (!row) return { revision: 0n, privacyEpoch: 0n, profile: {}, hasProfile: false, updatedAt: null };
    let profile: UserProfileV1 = {};
    if (row.profile_sealed !== null && row.profile_sealed !== undefined) {
      const opened = store.secrets.open(String(row.profile_sealed), profileScope(userId));
      profile = parseProfile(opened);
    }
    return {
      revision: BigInt(row.revision as number | string),
      privacyEpoch: BigInt(row.privacy_epoch as number | string),
      profile,
      hasProfile: row.profile_sealed !== null && row.profile_sealed !== undefined,
      updatedAt: row.updated_at ? new Date(row.updated_at as string | Date) : null,
    };
  } catch (error) {
    if (error instanceof HttpError && error.code === 'profile_unavailable') throw error;
    return fail(503, 'profile_unavailable');
  }
}

/** Metadata for administrators: only whether a profile exists and when it last changed; never decrypts or returns values. */
export function profileMeta(sealed: unknown, updatedAt: unknown): { has_profile: boolean; updated_at: string | null } {
  const has = sealed !== null && sealed !== undefined;
  return { has_profile: has, updated_at: updatedAt ? new Date(updatedAt as string | Date).toISOString() : null };
}

/**
 * Clears deferrals on unsent rows for a recipient whose quiet-hours policy just changed, was cleared or was disabled.
 * Network retry/backoff clocks, leases, sent and unknown rows stay exactly as they are. Wakes both workers in the same
 * transaction so PostgreSQL delivers the notification only if the change commits.
 */
export async function resetProfileDeferral(sql: Queryable, userId: string): Promise<void> {
  await sql`UPDATE notification_outbox SET profile_deferred_until=0,
      last_error=CASE WHEN last_error LIKE 'profile_unavailable:%' THEN NULL ELSE last_error END
    WHERE profile_recipient_id=${userId} AND profile_deferred_until<>0 AND state IN ('pending','retry','sending')`;
  await sql`UPDATE channel_outbox SET profile_deferred_until=0,
      last_error=CASE WHEN last_error LIKE 'profile_unavailable:%' THEN NULL ELSE last_error END
    WHERE profile_recipient_id=${userId} AND profile_deferred_until<>0 AND state IN ('queued','retry','sending')`;
  await sql`SELECT pg_notify('schedule_work', '')`;
  await sql`SELECT pg_notify('channel_work', '')`;
}

export async function writeProfileAudit(
  sql: Queryable, actorId: string, action: 'profile.update' | 'profile.clear' | 'profile.disabled',
  resourceId: string, revision: bigint, changedFields: readonly string[],
): Promise<void> {
  await sql`INSERT INTO profile_audit(actor_id, action, resource_id, revision, changed_field_names, created_at)
    VALUES(${actorId}, ${action}, ${resourceId}, ${revision.toString()}::bigint, ${[...changedFields]}::text[], now())`;
}
