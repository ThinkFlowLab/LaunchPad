import type { Queryable } from '../../db/database.js';
import type { Store } from '../../storage/database.js';
import { loadStoredProfile, profileDisplayName, type StoredProfile } from './repository.js';
import { profileDefaults, type ProfileDetail, type ProfileLanguage, type QuietWindow } from './schema.js';

/** What a private, interactive management reply may use. Delivery settings are deliberately absent. */
export interface PresentationPolicy {
  language: ProfileLanguage;
  detail: ProfileDetail;
  address: string;
  background: string | null;
  focus: { topics: string[]; repository_ids: string[] };
}

/** What a quiet-hours-aware delivery path may know. Free-form profile text is deliberately absent. */
export interface DeliveryPolicy {
  timezone: string;
  quiet_hours: QuietWindow[];
}

export interface ResolvedProfile {
  revision: bigint;
  privacyEpoch: bigint;
  hasProfile: boolean;
  presentation: PresentationPolicy;
  delivery: DeliveryPolicy;
}

/** Resolves the presentation projection for a person whose current repositories are `repositories`. */
export function resolvePresentation(store: Store, userId: string, repositories: readonly string[], profile: StoredProfile['profile']): PresentationPolicy {
  const defaults = profileDefaults();
  const visible = new Set(repositories);
  return {
    language: profile.language ?? defaults.language,
    detail: profile.reporting?.detail ?? defaults.reporting.detail,
    address: profile.address ?? profileDisplayName(store, userId),
    background: profile.background ?? null,
    focus: {
      topics: [...(profile.focus?.topics ?? [])],
      repository_ids: [...(profile.focus?.repository_ids ?? [])].filter(id => visible.has(id)),
    },
  };
}

/** Resolves only the delivery policy (timezone and quiet hours), never free text or repository focus. */
export function resolveDelivery(profile: StoredProfile['profile']): DeliveryPolicy {
  const defaults = profileDefaults();
  return {
    timezone: profile.timezone ?? defaults.timezone,
    quiet_hours: [...(profile.quiet_hours ?? [])],
  };
}

export function resolvedProfileFor(store: Store, userId: string, repositories: readonly string[], stored: StoredProfile): ResolvedProfile {
  return {
    revision: stored.revision,
    privacyEpoch: stored.privacyEpoch,
    hasProfile: stored.hasProfile && Object.keys(stored.profile).length > 0,
    presentation: resolvePresentation(store, userId, repositories, stored.profile),
    delivery: resolveDelivery(stored.profile),
  };
}

/** Loads and resolves a person's profile for private presentation. Storage failures surface as profile_unavailable. */
export async function resolvePersonalPresentation(store: Store, userId: string, repositories: readonly string[], sql: Queryable = store.pg.sql): Promise<ResolvedProfile> {
  const stored = await loadStoredProfile(store, sql, userId);
  return resolvedProfileFor(store, userId, repositories, stored);
}

/** Loads and resolves only the delivery policy for a verified recipient (never reads free-text fields into callers). */
export async function resolveRecipientDelivery(store: Store, userId: string, sql: Queryable = store.pg.sql): Promise<ResolvedProfile> {
  return resolvePersonalPresentation(store, userId, [], sql);
}
