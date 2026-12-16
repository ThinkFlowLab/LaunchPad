import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

// A staged snapshot can refer to unchanged shards that only exist in the previous generation.
export async function addObsoleteCiShards(skip: Set<string>, prevDir: string, stagingDir: string): Promise<void> {
  const snapshotPath = join(stagingDir, 'board/data/snapshot.json');
  try {
    if (!(await stat(snapshotPath)).isFile()) return;
    const snapshot = JSON.parse(await readFile(snapshotPath, 'utf8'));
    if (typeof snapshot?.schema_version !== 'number' || snapshot.schema_version < 6) return;

    const active = new Set<string>();
    function collect(shards: unknown): void {
      if (!shards || typeof shards !== 'object') return;
      for (const path of Object.values(shards)) {
        if (typeof path === 'string' && path.startsWith('./data/ci/')) active.add(`board/${path.slice(2)}`);
      }
    }
    collect(snapshot.sections?.ci?.data?.workflow_shards);
    const lines = snapshot.line_sections;
    if (lines && typeof lines === 'object') {
      for (const key of Object.keys(lines)) collect(lines[key]?.ci?.data?.workflow_shards);
    }

    async function walk(prefix: string): Promise<void> {
      let entries;
      try {
        entries = await readdir(join(prevDir, prefix), { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
        throw error;
      }
      for (const entry of entries) {
        const relative = `${prefix}/${entry.name}`;
        if (entry.isDirectory()) await walk(relative);
        else if (entry.isFile()) {
          const logical = relative.endsWith('.gz') ? relative.slice(0, -3) : relative;
          if (!active.has(logical)) skip.add(relative);
        }
      }
    }
    await walk('board/data/ci');
  } catch {
    // Discovery is best effort. The staging finalizer validates the snapshot.
  }
}
