import type { Row, Store } from '../storage/database.js';
import { oldRows } from '../tasks/repo/shape.js';
import { changedModels } from './repo.js';
import { fail } from '../core/security.js';
import { modelEndpoints } from './endpoints.js';
import { modelInterfaceTypes, type ModelInterfaceType } from './catalog.js';

// A provider is the models of one scope (one project, or the shared ones) saved under the same name (#1332). Its URL and
// key are still stored on every member and updated together; its interface is every member's manual interface_type.
const nameLimit = 100;

export function providerName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > nameLimit || /[\x00-\x1f\x7f]/.test(value)) return fail(400, 'invalid_provider_name');
  return value.trim();
}
/** The provider interface a form sends: null is "auto" (keep inferring per model), otherwise one manual interface. */
export function providerInterface(value: unknown): ModelInterfaceType | null {
  if (value === null || value === 'auto') return null;
  if (typeof value === 'string' && modelInterfaceTypes.includes(value as ModelInterfaceType)) return value as ModelInterfaceType;
  return fail(400, 'invalid_model_interface');
}
// The writers below run in the caller's PostgreSQL transaction (store.pg.sql follows it), which holds lockModelScope.
export async function providerMembers(store: Store, repo: string | null, name: string | null): Promise<Row[]> {
  const sql = store.pg.sql;
  return oldRows(await sql`SELECT * FROM models WHERE repository_id IS NOT DISTINCT FROM ${repo}
    AND provider_name IS NOT DISTINCT FROM ${name} ORDER BY id`) as Row[];
}
/** Names compare without case, so "DeepSeek" and "deepseek" cannot be two providers of one scope. */
export async function providerNameTaken(store: Store, repo: string | null, name: string, own: string | null = null): Promise<boolean> {
  const sql = store.pg.sql;
  return (await sql`SELECT 1 FROM models WHERE repository_id IS NOT DISTINCT FROM ${repo} AND lower(provider_name)=lower(${name})
    AND provider_name IS DISTINCT FROM ${own} LIMIT 1`).length > 0;
}
/** The address host, with -2, -3 … when the scope already has that name: what an unnamed provider is called. */
export async function defaultProviderName(store: Store, repo: string | null, apiUrl: string): Promise<string> {
  let host = 'provider'; try { host = new URL(apiUrl).host || host; } catch { /* Saved URLs were validated on write. */ }
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : '-' + n, name = host.slice(0, nameLimit - suffix.length) + suffix;
    if (!await providerNameTaken(store, repo, name)) return name;
  }
}
export async function saveProviderInterface(store: Store, modelId: string, interfaceType: ModelInterfaceType | null): Promise<void> {
  await store.pg.sql`INSERT INTO model_catalog_overrides(model_id,interface_type) VALUES(${modelId},${interfaceType})
    ON CONFLICT(model_id) DO UPDATE SET interface_type=excluded.interface_type`;
  await changedModels(store, 'model_catalog_overrides');
}
