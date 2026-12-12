import type { Store } from './database.js';

const sections = ['roles', 'rule_files', 'rule_overrides'] as const;
export type ExecutionConfigSection = typeof sections[number];
type BlobReader = Partial<Pick<Store, 'trajectories'>>;

/** Restore only the requested values. Other references stay available for a partial rewrite of the snapshot. */
export function resolveExecutionConfig(store: BlobReader, snapshot: any, requested: readonly ExecutionConfigSection[] = sections): any {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return snapshot;
  for (const key of requested) {
    const owner = key === 'rule_overrides' ? snapshot.policy : snapshot;
    const refKey = key + '_ref';
    if (!owner || !Object.hasOwn(owner, refKey)) continue;
    if (!Object.hasOwn(owner, key)) {
      if (!store.trajectories) throw new Error('execution_config_blob_reader_unavailable');
      owner[key] = store.trajectories.getBlob(owner[refKey]);
    }
    delete owner[refKey];
  }
  return snapshot;
}

/** The rule override text inside the frozen policy may include rules imported from an older snapshot. */
export async function storeExecutionConfig(store: Store, repositoryId: string, config: any) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return { snapshot: JSON.stringify(config), blobs: [] };
  const compact = { ...config };
  if (compact.policy && typeof compact.policy === 'object') compact.policy = { ...compact.policy };
  const blobs = new Set<string>();
  for (const key of sections) {
    const owner = key === 'rule_overrides' ? compact.policy : compact;
    if (!owner || owner[key] == null || (key === 'rule_overrides' && ['', '{}'].includes(owner[key]))) continue;
    const { $blob } = await store.trajectories.putBlob(owner[key], repositoryId);
    owner[key + '_ref'] = $blob;
    delete owner[key];
    blobs.add($blob);
  }
  return { snapshot: JSON.stringify(compact), blobs: [...blobs] };
}
