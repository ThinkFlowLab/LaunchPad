import type { Store } from '../../storage/database.js';
import type { Queryable } from '../../db/database.js';
import type { Actor } from '../../app/auth.js';
import { digest, fail, fields, type Json } from '../../core/security.js';
import { applyProfilePatch, parseProfilePatch, patchClearsContent, profileDefaults, type QuietWindow, type UserProfileV1 } from './schema.js';
import { loadStoredProfile, profileDisplayName, profileScope, resetProfileDeferral, writeProfileAudit, type StoredProfile } from './repository.js';
import { profileMetric } from './metrics.js';
import { configuredRedactor } from '../../core/redaction.js';

/** Rejects profile values carrying a configured credential or a recognized token shape (never store secrets). */
function containsCredential(store: Store, value: unknown, seen = new Set<string>()): boolean {
  const redactor = configuredRedactor(store);
  const visit = (item: unknown): boolean => {
    if (typeof item === 'string') return redactor.text(item) !== item;
    if (Array.isArray(item)) return item.some(visit);
    if (item && typeof item === 'object') {
      return Object.entries(item as Record<string, unknown>).some(([key, child]) => {
        if (seen.has(key)) return false;
        return visit(child);
      });
    }
    return false;
  };
  return visit(value);
}

export interface ProfileResponse {
  schema_version: 1;
  revision: string;
  has_profile: boolean;
  profile: UserProfileV1;
  effective: {
    language: 'zh-CN' | 'en';
    timezone: string;
    address: string;
    background: string | null;
    reporting: { detail: 'concise' | 'standard' | 'thorough' };
    quiet_hours: QuietWindow[];
    focus: { topics: string[]; repository_ids: string[] };
  };
  unavailable_repository_count: number;
  updated_at: string | null;
}

export interface ClearResponse { ok: true; revision: string; has_profile: false }

const displayName = profileDisplayName;

const revisionPattern = /^(?:0|[1-9]\d{0,18})$/;
const revisionProblem = (value: unknown): 'profile_revision_required' | 'profile_invalid' | null => {
  if (value === undefined || value === null) return 'profile_revision_required';
  if (typeof value !== 'string' || !revisionPattern.test(value)) return 'profile_invalid';
  return null;
};
const parseRevision = (value: unknown): bigint => {
  const problem = revisionProblem(value);
  if (problem) return fail(400, problem);
  return BigInt(value as string);
};
/** Invalid/missing revisions carry the current revision (never any profile body) so clients can reload cleanly. */
const failRevision = async (store: Store, actor: Actor, problem: 'profile_revision_required' | 'profile_invalid'): Promise<never> => {
  const rows = await store.pg.sql`SELECT revision FROM user_profiles WHERE user_id=${actor.id}`;
  const current = rows.length ? BigInt(rows[0]!.revision as number | string).toString() : '0';
  return fail(400, problem, undefined, { current_revision: current });
};

/** Filters stored/focus repository ids by current visibility; the stored value keeps unavailable ids hidden and counted. */
function visibleProfile(profile: UserProfileV1, repositories: readonly string[]): { profile: UserProfileV1; unavailable: number; repositoryIds: string[] } {
  const visible = new Set(repositories);
  if (!profile.focus) return { profile, unavailable: 0, repositoryIds: [] };
  const ids = profile.focus.repository_ids ?? [];
  const kept = ids.filter(id => visible.has(id));
  const unavailable = ids.length - kept.length;
  const nextFocus = { ...profile.focus };
  if (nextFocus.repository_ids !== undefined) nextFocus.repository_ids = kept;
  const next: UserProfileV1 = { ...profile };
  if (Object.keys(nextFocus).length) next.focus = nextFocus; else delete next.focus;
  return { profile: next, unavailable, repositoryIds: kept };
}

function responseFrom(store: Store, actor: Actor, stored: StoredProfile): ProfileResponse {
  const { profile, unavailable, repositoryIds } = visibleProfile(stored.profile, actor.repositories);
  const defaults = profileDefaults();
  const effectiveFocus = { topics: profile.focus?.topics ?? [], repository_ids: repositoryIds };
  return {
    schema_version: 1,
    revision: stored.revision.toString(),
    has_profile: stored.hasProfile && Object.keys(profile).length > 0,
    profile,
    effective: {
      language: profile.language ?? defaults.language,
      timezone: profile.timezone ?? defaults.timezone,
      address: profile.address ?? displayName(store, actor.id),
      background: profile.background ?? null,
      reporting: { detail: profile.reporting?.detail ?? defaults.reporting.detail },
      quiet_hours: profile.quiet_hours ?? [],
      focus: effectiveFocus,
    },
    unavailable_repository_count: unavailable,
    updated_at: stored.updatedAt ? stored.updatedAt.toISOString() : null,
  };
}

/** GET /api/me/profile. Reading never creates a row; a missing row is revision "0" with defaults. */
export async function getProfile(store: Store, actor: Actor): Promise<ProfileResponse> {
  const stored = await loadStoredProfile(store, store.pg.sql, actor.id);
  profileMetric('profile_read_total', { outcome: stored.hasProfile ? 'present' : 'empty' });
  return responseFrom(store, actor, stored);
}

const authorizeWrite = async (
  store: Store, actor: Actor, revision: bigint, tokenHash: string | undefined, sql: Queryable,
): Promise<StoredProfile> => {
  const [user] = await sql`SELECT u.active, p.active AS principal_active, p.kind FROM users u
    JOIN principals p ON p.user_id = u.id WHERE u.id = ${actor.id} FOR UPDATE OF u`;
  if (!user || !user.active || user.kind !== 'human' || !user.principal_active) return fail(401, 'login_required');
  if (tokenHash) {
    const sessions = await sql`SELECT 1 FROM sessions WHERE token_hash=${tokenHash} AND user_id=${actor.id} AND expires_at > clock_timestamp()`;
    if (!sessions.length) return fail(401, 'login_required');
  }
  const current = await loadStoredProfile(store, sql, actor.id);
  if (current.revision !== revision) return fail(409, 'profile_revision_conflict', undefined, { current_revision: current.revision.toString() });
  return current;
};

/** PUT /api/me/profile: optimistic concurrency by revision; same-value patches are no-ops and do not bump revision. */
export async function updateProfile(store: Store, actor: Actor, body: Json, tokenHash?: string): Promise<ProfileResponse> {
  fields(body, ['revision', 'patch']);
  const problem = revisionProblem(body.revision);
  if (problem) return await failRevision(store, actor, problem);
  const revision = parseRevision(body.revision);
  const patch = parseProfilePatch(body.patch);
  if (containsCredential(store, patch)) return fail(400, 'profile_invalid');
  const visible = new Set(actor.repositories);
  const requestedRepos = patch.focus?.repository_ids;
  if (Array.isArray(requestedRepos) && requestedRepos.some(id => !visible.has(id))) return fail(403, 'profile_repository_forbidden');
  let changed = false;
  store.checkAuthorization();
  await store.pg.transaction(async sql => {
    const current = await authorizeWrite(store, actor, revision, tokenHash, sql);
    const applied = applyProfilePatch(current.profile, patch);
    if (!applied.changed.length) return;
    const nextRevision = current.revision + 1n;
    const clears = patchClearsContent(current.profile, patch, applied.removed);
    const nextPrivacyEpoch = clears ? current.privacyEpoch + 1n : current.privacyEpoch;
    const hasFields = Object.keys(applied.profile).length > 0;
    const sealed = hasFields ? store.secrets.seal(applied.profile, profileScope(actor.id)) : null;
    await sql`INSERT INTO user_profiles(user_id, schema_version, revision, profile_sealed, privacy_epoch, created_at, updated_at)
      VALUES(${actor.id}, 1, ${nextRevision.toString()}::bigint, ${sealed}, ${nextPrivacyEpoch.toString()}::bigint, now(), now())
      ON CONFLICT (user_id) DO UPDATE SET schema_version=1, revision=EXCLUDED.revision, profile_sealed=EXCLUDED.profile_sealed,
        privacy_epoch=EXCLUDED.privacy_epoch, updated_at=now()`;
    await writeProfileAudit(sql, actor.id, 'profile.update', actor.id, nextRevision, applied.changed);
    // Any profile update wakes rows deferred by an earlier policy snapshot; network next_attempt backoff and the
    // subscription policy clock are preserved, and the worker recomputes the effective quiet window.
    await resetProfileDeferral(sql, actor.id);
    changed = true;
  });
  profileMetric('profile_write_total', { outcome: changed ? 'updated' : 'noop' });
  if (changed) await store.changes.changed('user_profiles');
  return getProfile(store, actor);
}

/** DELETE /api/me/profile?revision=N: idempotent when already empty at the current revision; otherwise a tombstone. */
export async function clearProfile(store: Store, actor: Actor, revisionValue: unknown, tokenHash?: string): Promise<ClearResponse> {
  const problem = revisionProblem(revisionValue);
  if (problem) return await failRevision(store, actor, problem);
  const revision = parseRevision(revisionValue);
  let result: ClearResponse = { ok: true, revision: revision.toString(), has_profile: false };
  let changed = false;
  store.checkAuthorization();
  await store.pg.transaction(async sql => {
    const current = await authorizeWrite(store, actor, revision, tokenHash, sql);
    if (!current.hasProfile && !Object.keys(current.profile).length) {
      result = { ok: true, revision: current.revision.toString(), has_profile: false };
      return;
    }
    const nextRevision = current.revision + 1n;
    const nextPrivacyEpoch = current.privacyEpoch + 1n;
    const beforeFields = Object.keys(current.profile);
    await sql`UPDATE user_profiles SET profile_sealed=NULL, revision=${nextRevision.toString()}::bigint,
      privacy_epoch=${nextPrivacyEpoch.toString()}::bigint, updated_at=now() WHERE user_id=${actor.id}`;
    await writeProfileAudit(sql, actor.id, 'profile.clear', actor.id, nextRevision, beforeFields);
    await resetProfileDeferral(sql, actor.id);
    result = { ok: true, revision: nextRevision.toString(), has_profile: false };
    changed = true;
  });
  profileMetric('profile_write_total', { outcome: changed ? 'deleted' : 'noop' });
  if (changed) await store.changes.changed('user_profiles');
  return result;
}

/**
 * Disabling a user clears their sealed profile inside the same transaction as `setUserActive`. The tombstone revision
 * and privacy epoch advance so an active turn or stale client cannot resurrect or reuse the old profile; re-enabling
 * never restores it. Called by src/identity/users.ts.
 */
export async function clearProfileOnDisable(store: Store, sql: Queryable, userId: string, actorId: string): Promise<void> {
  const [row] = await sql`SELECT revision, profile_sealed, privacy_epoch FROM user_profiles WHERE user_id=${userId} FOR UPDATE`;
  if (!row) return;
  let beforeFields: string[] = [];
  try {
    if (row.profile_sealed !== null && row.profile_sealed !== undefined) {
      const opened = store.secrets.open(String(row.profile_sealed), profileScope(userId));
      if (opened && typeof opened === 'object') beforeFields = Object.keys(opened);
    }
  } catch { /* The audit records only field names it can read; never block or leak values while disabling. */ }
  const nextRevision = BigInt(row.revision as number | string) + 1n;
  const nextPrivacyEpoch = BigInt(row.privacy_epoch as number | string) + 1n;
  await sql`UPDATE user_profiles SET profile_sealed=NULL, revision=${nextRevision.toString()}::bigint,
    privacy_epoch=${nextPrivacyEpoch.toString()}::bigint, updated_at=now() WHERE user_id=${userId}`;
  await writeProfileAudit(sql, actorId, 'profile.disabled', userId, nextRevision, beforeFields);
  await resetProfileDeferral(sql, userId);
}

/** Batch metadata for GET /api/users in one read, without decrypting any profile. */
export async function profileMetaBatch(store: Store, userIds: readonly string[]): Promise<Map<string, { has_profile: boolean; updated_at: string | null }>> {
  const result = new Map<string, { has_profile: boolean; updated_at: string | null }>();
  if (!userIds.length) return result;
  const rows = await store.pg.sql`SELECT user_id, profile_sealed IS NOT NULL AS has_profile, updated_at FROM user_profiles WHERE user_id=ANY(${userIds}::text[])`;
  for (const row of rows) result.set(String(row.user_id), {
    has_profile: !!row.has_profile, updated_at: row.updated_at ? new Date(row.updated_at as string | Date).toISOString() : null,
  });
  return result;
}

/** Session hash used by the API adapter so a write re-checks that the session that authorized it is still live. */
export const profileTokenHash = (token: string) => digest(token);
