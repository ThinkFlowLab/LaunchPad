import type { Store } from '../storage/database.js';
import { modelCatalog } from '../models/catalog.js';

/**
 * What the platform wizard saved (src/onboarding/service.ts): platform settings in PostgreSQL, read from the store's
 * in-process snapshot, so synchronous readers keep reading them without a database round trip.
 */
export function onboardingObject(store: Store, key: 'public' | 'app'): Record<string, unknown> | null {
  const value = store.settings.get(`onboarding.${key}`);
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/** The wizard's default shared model id, if one was chosen. */
export function onboardingModel(store: Store): string | null {
  const value = store.settings.get('onboarding.model');
  return typeof value === 'string' && value ? value : null;
}
/** The wizard's model while it is still a shared model (from the catalog view), or null. */
export function onboardingSharedModel(store: Store): string | null {
  const id = onboardingModel(store), model = id ? modelCatalog(store).model(id) : undefined;
  return model && model.repository_id === null ? id : null;
}
