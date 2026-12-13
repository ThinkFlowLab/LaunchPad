import type { ImportedTable, ImportStep } from './engine.js';
import { hasSourceTable, importTime, notTime } from './convert.js';

const candidateColumns = ['id', 'repository_id', 'skill_id', 'slug', 'base_version_id', 'base_version', 'name', 'description',
  'files', 'file_count', 'total_bytes', 'content_hash', 'status', 'rejection_reason', 'created_at', 'created_by', 'updated_at', 'updated_by'] as const;
const eventColumns = ['id', 'candidate_id', 'event', 'from_status', 'to_status', 'detail', 'actor', 'created_at'] as const;

/** The draft and transition history owned by DigMate's experimental skill-candidate API. */
export const skillCandidatesImport: ImportStep = {
  name: 'skill-candidates',
  read(source, earlier) {
    const projects = new Set(earlier.find(table => table.table === 'repositories')?.rows.map(row => String(row.id)));
    const findSkill = hasSourceTable(source, 'skills')
      ? source.prepare('SELECT scope_kind, repository_id FROM skills WHERE id=?')
      : undefined;
    const candidates = new Set<string>();
    const tables: { table: string; columns: readonly string[]; skip?: (row: Record<string, unknown>) => string | undefined }[] = [
      { table: 'skill_candidates', columns: candidateColumns, skip(row) {
        if (!projects.has(String(row.repository_id))) return `repository ${String(row.repository_id)} was not imported`;
        const skill = findSkill?.get(String(row.skill_id));
        if (!skill || (skill.scope_kind !== 'builtin' && skill.repository_id !== row.repository_id))
          return `skill ${String(row.skill_id)} is unavailable in the project`;
        return undefined;
      } },
      { table: 'skill_candidate_events', columns: eventColumns, skip(row) {
        return candidates.has(String(row.candidate_id)) ? undefined : `candidate ${String(row.candidate_id)} was not imported`;
      } },
    ];
    return tables.flatMap(({ table, columns, skip }): ImportedTable[] => {
      if (!hasSourceTable(source, table)) return [];
      const sourceRows = Number(source.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);
      // Later evaluation rows are prepared before COPY consumes the payload stream.
      if (table === 'skill_candidates') {
        for (const row of source.prepare('SELECT id,repository_id,skill_id,created_at,updated_at FROM skill_candidates').iterate())
          if (!skip?.(row) && importTime(row.created_at) && importTime(row.updated_at)) candidates.add(String(row.id));
      }
      const skipped: ImportedTable['skipped'] = [];
      function* batches() {
        for (const row of source.prepare(`SELECT ${columns.join(',')} FROM ${table} ORDER BY ${table === 'skill_candidate_events' ? 'rowid' : 'id'}`).iterate()) {
          let reason = skip?.(row);
          for (const column of ['created_at', 'updated_at']) {
            if (!(column in row) || reason) continue;
            const date = importTime(row[column]);
            if (date) row[column] = date.toISOString();
            else reason = notTime(column, row[column]);
          }
          if (reason) { skipped.push({ row: String(row.id), reason }); continue; }
          yield [row];
        }
      }
      return [{ table, key: ['id'], sourceRows, rows: [], skipped, batches, copy: true, acceptedKeys: table === 'skill_candidates' ? candidates : undefined }];
    });
  },
};
