import { configurationTables, policyColumns } from '../../projects/repo/configuration.js';
import type { ImportedTable, ImportStep } from './control.js';
import { hasSourceTable, importTime, notTime } from './convert.js';

export const configurationImport: ImportStep = {
  name: 'role-configuration',
  requires: ['migration:381:builtin-role-permissions', 'migration:705:retire-acp-backend', 'migration:1068:follow-builtin-defaults',
    'migration:1072:actions-write', 'migration:1359:skill-bundles-v3', 'migration:1555:direct-skill-refs'],
  read(source, earlier) {
    const projects = new Set(earlier.find(t => t.table === 'repositories')?.rows.map(row => String(row.id)));
    const tables = [
      ['policies', ['repository_id'], policyColumns.slice(1)],
      ...configurationTables,
    ] as const;
    const imported = tables.flatMap(([table, key, columns]): ImportedTable[] => {
      if (!hasSourceTable(source, table)) return [];
      const schema = new Set(source.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
      const projection = [...key, ...columns].filter(name => schema.has(name)).join(',');
      const sourceRows = Number(source.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);
      const copy = table === 'skill_versions' || table === 'skill_bundle_revisions';
      function* batches(): Iterable<Record<string, unknown>[]> {
        let batch: Record<string, unknown>[] = [];
        for (const row of source.prepare(`SELECT ${projection} FROM ${table} ORDER BY ${key.join(',')}`).iterate()) {
          for (const column of ['created_at', 'updated_at', 'migrated_at']) {
            if (!(column in row)) continue;
            const date = importTime(row[column]);
            if (!date) throw new Error(`${table}: ${notTime(column, row[column])}`);
            row[column] = date.toISOString();
          }
          batch.push(row);
          if (batch.length === (copy ? 1 : 500)) { yield batch; batch = []; }
        }
        if (batch.length) yield batch;
      }
      return [{ table, key: [...key], sourceRows, rows: [], batches, skipped: [],
        copy }];
    });
    if (!hasSourceTable(source, 'settings')) return imported;
    const skipped: ImportedTable['skipped'] = [];
    const exists = source.prepare('SELECT 1 FROM repositories WHERE id=?');
    const rows = source.prepare("SELECT substr(key,7) AS repository_id,value FROM settings WHERE key LIKE 'roles:%' ORDER BY key").all()
      .filter(row => {
        const id = String(row.repository_id);
        if (projects.has(id)) return true;
        // A deleted project's orphan settings key is obsolete. A failed project conversion is not.
        skipped.push({ row: id, reason: exists.get(id) ? 'repository was not imported' : 'repository no longer exists' });
        return false;
      })
      .map(row => {
        const config = JSON.parse(String(row.value));
        const revision = Number(config.revision ?? 0);
        if (!Number.isSafeInteger(revision) || revision < 0) throw new Error(`invalid role revision for ${row.repository_id}`);
        return { repository_id: row.repository_id, revision, follows_default: config.schema === 2 && !Array.isArray(config.roles), config: row.value };
      });
    return [...imported, { table: 'role_config_heads', key: ['repository_id'], sourceRows: rows.length + skipped.length, rows, skipped }];
  },
};
