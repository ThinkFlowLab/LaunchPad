import { statfsSync } from 'node:fs';
import type { Store } from './database.js';

// The free-space guard (#671). Background work that writes (the payload migration here, the ledger migration in the
// manager, manager/disk.mjs) pauses while the data disk has less than its reserve left, the smaller of 5 % of the disk
// and 50 GiB; the storage page shows an alert and the log says once when that starts and ends. A task does not start
// preparing while less than its floor is left, and a write that fails because the disk is full stops it as disk_full,
// waiting for space, instead of as a runtime fault; so does a write or command in the project computer that fails for
// want of space (runner/disk.mjs).
const GiB = 1024 ** 3;
export const reserveBytes = (total: number) => Math.min(Math.floor(total * 0.05), 50 * GiB);
/**
 * The task-start floor: room for a task's checkouts, dependency installs and test output. 10 GiB (5 % of a disk under
 * 200 GiB), or three times what one task of the project recently took on its computer when that is more
 * (taskUsageBytes), but never more than a quarter of the disk. It is separate from
 * the reserve: a large disk below its reserve still starts tasks.
 */
export const floorBytes = (total: number, taskBytes = 0) =>
  Math.min(Math.max(Math.min(Math.floor(total * 0.05), 10 * GiB), 3 * taskBytes), Math.floor(total * 0.25));

// The most one task of each project took on its computer at the last volume scan, per store (noteTaskUsage).
const taskUsage = new WeakMap<Store, Map<string, number>>();
/**
 * Records, from a computer's volume scan (the size of each task directory), the most disk one task of the project took
 * there: its task directories together, since a task checks out one for itself and one for each role or evaluator; a
 * directory no record names counts on its own. The directories a scan finds are the recent ones (they are removed a day
 * or a week after their task ends). StorageReport calls it once per scan; the task-start floor reads it (taskUsageBytes).
 */
export async function noteTaskUsage(store: Store, repo: string, entries: { name: string; bytes: number }[]): Promise<number> {
  const size = new Map(entries.map(entry => [entry.name, Math.max(0, Number(entry.bytes) || 0)])), perTask = new Map<string, number>();
  for (const row of await store.pg.sql`SELECT workspace_id,task_id FROM task_workspaces WHERE repository_id=${repo} AND task_id<>'' AND workspace_id=ANY(${[...size.keys()]})`)
    perTask.set(row.task_id, (perTask.get(row.task_id) ?? 0) + (size.get(row.workspace_id) ?? 0));
  const most = Math.max(0, ...perTask.values(), ...size.values());
  let projects = taskUsage.get(store); if (!projects) taskUsage.set(store, projects = new Map());
  projects.set(repo, most);
  return most;
}
/** What noteTaskUsage last recorded for the project; 0 before its computer's first scan since this process started. */
export const taskUsageBytes = (store: Store, repo: string): number => taskUsage.get(store)?.get(repo) ?? 0;

export interface DiskState { free_bytes: number; total_bytes: number; used_bytes: number; reserve_bytes: number; floor_bytes: number; low: boolean }

/** Free and total bytes of the file system holding path, with its reserve and task-start floor; null when it cannot be read. */
export function diskState(path: string): DiskState | null {
  try {
    const stats = statfsSync(path), free = stats.bavail * stats.bsize, total = stats.blocks * stats.bsize, reserve = reserveBytes(total), floor = floorBytes(total);
    // used: blocks in use, without the blocks reserved for root that free_bytes (what a process can still write) leaves out.
    return { free_bytes: free, total_bytes: total, used_bytes: (stats.blocks - stats.bfree) * stats.bsize, reserve_bytes: reserve, floor_bytes: floor, low: free < reserve };
  } catch { return null; }
}

/** An error that means the disk (or the database on it) is full. */
export function diskFull(error: unknown): boolean {
  const value = error as { code?: unknown; message?: unknown } | null;
  // PostgreSQL reports disk_full as SQLSTATE 53100.
  return ['ENOSPC', 'EDQUOT', '53100'].includes(String(value?.code))
    || /no space left on device/i.test(String(value?.message ?? ''));
}

export class DiskGuard {
  private at = 0;
  private last: DiskState | null = null;
  private low = false;
  constructor(readonly path: string, private readonly options: { ttlMs?: number; log?: (line: string) => void; state?: (path: string) => DiskState | null } = {}) {}
  /** The disk now, statfs at most once per ttlMs; logs when the free space falls below the reserve and when it is back. */
  check(): DiskState | null {
    if (Date.now() - this.at < (this.options.ttlMs ?? 10_000)) return this.last;
    this.at = Date.now(); this.last = (this.options.state ?? diskState)(this.path);
    const low = !!this.last?.low;
    if (low !== this.low) (this.options.log ?? console.warn)(low
      ? `[disk] ${this.path}: ${gib(this.last!.free_bytes)} free, below the reserve of ${gib(this.last!.reserve_bytes)}; background writes pause`
      : `[disk] ${this.path}: ${gib(this.last?.free_bytes ?? 0)} free again; background writes resume`);
    this.low = low;
    return this.last;
  }
}
const gib = (bytes: number) => (bytes / GiB).toFixed(1) + ' GiB';
