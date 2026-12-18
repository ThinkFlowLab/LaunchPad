import type { Store } from '../storage/database.js';
import { blobValue, taskInput } from '../storage/payloads.js';

// What a decision's component matching may look at (#55 §2.3): the facts the platform already persisted, never a
// GitHub call and never a guess from a title or a body. Two kinds of facts exist in the control database today:
//
//   - the labels of the Issue a task was created for, as `tasks.input.object.labels` kept the object it fetched;
//   - the paths a pull request changed, as the task's context files kept them (`files.json`), next to the smaller
//     `behavior_changes` and `workflow_files` lists the input carries inline.
//
// A pull request object fetched from `/pulls/:number` carries no labels, so a PR card matches by path only, and a task
// with neither fact belongs to no component. A blob that is gone or unreadable is not an error: it means no fact.

export interface SourceFacts { labels: string[]; paths: string[] }

const empty = (): SourceFacts => ({ labels: [], paths: [] });

function labelNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(entry => typeof entry === 'string' ? entry : (entry && typeof entry === 'object' ? (entry as { name?: unknown }).name : null))
    .filter((name): name is string => typeof name === 'string' && name.trim().length > 0);
}

function pathList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
}

/** The persisted labels and changed paths of each task, read once for all of them. */
export async function loadSourceFacts(store: Store, taskIds: readonly string[]): Promise<Map<string, SourceFacts>> {
  const facts = new Map<string, SourceFacts>();
  const ids = [...new Set(taskIds)].filter(Boolean);
  if (!ids.length) return facts;
  for (const row of await store.pg.sql`SELECT id, input FROM tasks WHERE id = ANY(${ids}::text[])`) {
    const id = String(row.id);
    try {
      const input = taskInput(store, row.input);
      const labels = new Set<string>([
        ...labelNames(input?.object?.labels),
        ...labelNames(input?.bot_pr?.labels),
      ]);
      const paths = new Set<string>([...pathList(input?.behavior_changes), ...pathList(input?.workflow_files)]);
      const contextFiles = blobValue(store, input?.context_files) as Record<string, string> | undefined;
      for (const [name, text] of Object.entries(contextFiles ?? {})) {
        if (!/(?:^|\/)files\.json$/.test(name) || typeof text !== 'string') continue;
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { continue; }
        if (!Array.isArray(parsed)) continue;
        for (const file of parsed) {
          if (!file || typeof file !== 'object') continue;
          for (const key of ['filename', 'previous_filename'] as const) {
            const path = (file as Record<string, unknown>)[key];
            if (typeof path === 'string' && path.trim()) paths.add(path);
          }
        }
      }
      facts.set(id, { labels: [...labels], paths: [...paths] });
    } catch {
      // A payload that cannot be read back is not evidence: the item simply matches no component.
      facts.set(id, empty());
    }
  }
  for (const id of ids) if (!facts.has(id)) facts.set(id, empty());
  return facts;
}
