import type { Database } from '../database.js';
import { loadMigrations, migrationsDir, type Migration } from '../migrate.js';
import { importDatabase, recordImport, type ImportReport, type ImportStep } from './engine.js';
import { hasSourceTable } from './convert.js';
import { settingsImport } from './settings.js';
import { accountsImport } from './accounts.js';
import { installationsImport } from './installations.js';
import { identityImport } from './identity.js';
import { memberCacheImport } from './member-cache.js';
import { tasksImport } from './tasks.js';
import { trajectoriesImport } from './trajectories.js';
import { dispatchImport } from './dispatch.js';
import { reviewImport } from './review.js';
import { deliveryImport } from './delivery.js';
import { configurationImport } from './configuration.js';
import { skillCandidatesImport } from './skill-candidates.js';
import { roleRuntimeImport } from './role-runtime.js';
import { managementImport } from './management.js';
import { eventIntakeImport } from './event-intake.js';
import { boardModelsImport } from './board-models.js';
import { channelsImport } from './channels.js';
import { projectConfigurationImport } from './project-configuration.js';
import { prMetricsImport } from './pr-metrics.js';
import { projectOperationsImport } from './project-operations.js';
import { schedulesImport } from './schedules.js';
import { clusterEnvironmentsImport } from './cluster-environments.js';
import { auditImport } from './audit.js';
import { automationImport } from './automation.js';

// The one-time move of a control plane's SQLite file into PostgreSQL (design/postgresql, W1 §5): the control plane's
// steps, run by the shared import (engine.ts).

export type { ImportedTable, ImportReport, ImportStep, TableReport } from './engine.js';

// Rebuilding old projections during COPY is both expensive and lossy (expired delivery bodies).
// The ALTERs roll back with the import. Missing feeds retain their normal projection triggers.
const projections: ImportStep = {
  name: 'projection sources',
  read(source) {
    const present = ['board_objects', 'board_issue_tasks', 'board_pr_tasks'].filter(name => hasSourceTable(source, name));
    if (present.length && present.length < 3) throw new Error('incomplete SQLite board projection tables');
    return [];
  },
  async start(sql, source) {
    if (hasSourceTable(source, 'board_objects')) {
      await sql`ALTER TABLE tasks DISABLE TRIGGER board_tasks_insert`;
      await sql`ALTER TABLE task_write_grants DISABLE TRIGGER board_grants_insert`;
      await sql`ALTER TABLE deliveries DISABLE TRIGGER board_deliveries_insert`;
    }
    if (hasSourceTable(source, 'schedule_events')) await sql`ALTER TABLE deliveries DISABLE TRIGGER schedule_ci_event`;
  },
};
const resumeProjections: ImportStep = {
  name: 'resume projections',
  read: () => [],
  async finish(sql, source) {
    if (hasSourceTable(source, 'board_objects')) {
      await sql`ALTER TABLE tasks ENABLE TRIGGER board_tasks_insert`;
      await sql`ALTER TABLE task_write_grants ENABLE TRIGGER board_grants_insert`;
      await sql`ALTER TABLE deliveries ENABLE TRIGGER board_deliveries_insert`;
    }
    if (hasSourceTable(source, 'schedule_events')) await sql`ALTER TABLE deliveries ENABLE TRIGGER schedule_ci_event`;
  },
};

export const controlImportSteps: ImportStep[] = [projections, settingsImport, accountsImport, installationsImport, identityImport, memberCacheImport, tasksImport, trajectoriesImport, dispatchImport, reviewImport, deliveryImport, configurationImport, skillCandidatesImport, roleRuntimeImport, managementImport, eventIntakeImport, boardModelsImport, channelsImport, projectConfigurationImport, projectOperationsImport, prMetricsImport, schedulesImport, clusterEnvironmentsImport, automationImport, auditImport, resumeProjections];
export function importControl(sourcePath: string, db: Database, options: { steps?: ImportStep[]; migrations?: Migration[]; sample?: number; log?: (line: string) => void } = {}): Promise<ImportReport> {
  const steps = options.steps ?? [{
    name: 'assistant memory preflight',
    read(source) {
      const legacy = source.prepare("SELECT 1 FROM sqlite_schema WHERE name='service_role_memory' AND type='table'").get();
      if (legacy && source.prepare('SELECT 1 FROM service_role_memory LIMIT 1').get())
        throw new Error('the source still contains legacy assistant memory; let the last SQLite version move it to its assistant-homes volume before importing');
      return [];
    },
  } satisfies ImportStep, ...controlImportSteps];
  return importDatabase(sourcePath, db, {
    steps,
    migrations: options.migrations ?? loadMigrations(migrationsDir('control')),
    sample: options.sample,
    log: options.log,
    finish: options.steps ? undefined : async (sql, report) => {
      // Diagnostic subsets may report rejected rows, but a cutover must not certify an incomplete task graph.
      const incomplete = report.tables.find(t => t.step === 'tasks' && t.written !== t.source_rows);
      if (incomplete) {
        const first = incomplete.skipped[0];
        throw new Error(`incomplete task import: ${incomplete.table} row ${first?.row} (${first?.reason})`);
      }
      await recordImport(sql, report, ({ table }, { reason }) =>
        (table === 'settings' && reason === 'cleared (null): no row') ||
        (table === 'sessions' && reason === 'expired') ||
        (table === 'agent_api_tokens' && reason === 'revoked') ||
        (table === 'release_preflights' && reason === 'preflight expired at cutover') ||
        (table === 'role_config_heads' && reason === 'repository no longer exists'));
    },
  });
}
