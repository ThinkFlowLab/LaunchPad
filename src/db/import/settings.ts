import type { DatabaseSync } from 'node:sqlite';
import { concurrencyValue, platformConcurrencyValue } from '../../app/settings.js';
import { validateProjectToolsQuotaGb } from '../../projects/tools.js';
import type { ImportStep, ImportedTable } from './control.js';
import type { SettingValue } from '../../app/platform-settings.js';
import { fail } from '../../core/security.js';

// Platform settings of the SQLite key-value table that moved to the PostgreSQL `settings` table (W1 §3). The old
// table stored numbers as their text, and the owner's validation decides what is still a valid value; the sealed GitHub
// login configuration stays the sealed text, a JSON string.
const number = (validate: (value: unknown) => number) => (text: string) => validate(/^-?\d+$/.test(text.trim()) ? Number(text) : NaN);
// The platform wizard (W4c) kept JSON text: objects for the address and the App, the model id, the sealed tunnel token
// and two flags. A JSON null (a cleared token) is no row.
const json = (check: (value: unknown) => boolean) => (text: string): SettingValue => {
  const value = JSON.parse(text) as SettingValue;
  return check(value) ? value : fail(400, 'invalid');
};
const object = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value);
// The keys W11a moved: JSON objects, counts kept as their text, and ISO times or other plain text kept as a string.
const count = number(value => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : fail(400, 'invalid'));
const plain = (value: string): SettingValue => value || fail(400, 'empty');
const moved: Record<string, (text: string) => SettingValue> = {
  'tasks.concurrency': number(concurrencyValue),
  'tasks.platform_concurrency': text => text.trim() === 'null' ? null : platformConcurrencyValue(/^-?\d+$/.test(text.trim()) ? Number(text) : NaN),
  'project_tools.quota_gb': number(validateProjectToolsQuotaGb),
  'identity.github_login': text => text || fail(400, 'empty'),
  'onboarding.public': json(object),
  'onboarding.app': json(object),
  'onboarding.model': json(value => typeof value === 'string' && !!value),
  'onboarding.tunnel': json(value => typeof value === 'string' && !!value),
  'onboarding.installation_skipped': json(value => typeof value === 'boolean'),
  'onboarding.complete': json(value => typeof value === 'boolean'),
  ...Object.fromEntries(['storage_retention', 'feedback_box', 'memory_consolidation', 'public_board.origin', 'assistant_computers.homes',
    'compaction', 'manual_reclaim', 'retention_cleanup', 'workspace_cleanup'].map(key => [key, json(object)])),
  'agent_tools.retain_count': count,
  'deliveries.rejected_pruned_total': count,
  ...Object.fromEntries(['external_token_audience', 'task_metrics_v1', 'workspace_records_recovered', 'rules.bot_imported',
    'channel_service_binding_actions_write_migrated', 'channel_service_binding_models_migrated', 'board_ingest_audience'].map(key => [key, plain])),
  'storage_scan_schedule': json(object),
  'storage_footprint': json(object),
  // The old table kept the flag as '1' or '0'.
  ...Object.fromEntries(['eval.task_bank_ui', 'eval.skill_candidates_ui', 'eval.skill_variants_pairing', 'eval.skill_promotion'].map(key => [key,
    (text: string) => text === '1' ? true : text === '0' ? false : fail(400, 'invalid')])),
};
// Keys with an id after the prefix: the last probe of a model, the revision of a project's board scripts and board data,
// a GitHub App account's settings page.
const prefixed: Record<string, (text: string) => SettingValue> = { 'model_probe:': json(object), 'board_scripts_rev:': count, 'board_data_rev:': count, 'github_app.settings:': json(object) };
const convert = (key: string) => moved[key] ?? Object.entries(prefixed).find(([prefix]) => key.startsWith(prefix))![1];
const sealed = new Set(['identity.github_login', 'onboarding.tunnel']);

export const settingsImport: ImportStep = {
  name: 'settings',
  read(source: DatabaseSync): ImportedTable[] {
    const keys = Object.keys(moved), prefixes = Object.keys(prefixed);
    const found = source.prepare(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => '?').join(',')})${prefixes.map(() => ' OR (substr(key, 1, ?) = ? AND length(key) > ?)').join('')} ORDER BY key`)
      .all(...keys, ...prefixes.flatMap(prefix => [prefix.length, prefix, prefix.length])) as { key: string; value: string }[];
    const rows: Record<string, unknown>[] = [], skipped: ImportedTable['skipped'] = [];
    for (const { key, value } of found) {
      if (key.startsWith('onboarding.') && value.trim() === 'null') { skipped.push({ row: key, reason: 'cleared (null): no row' }); continue; }
      try { rows.push({ key, value: convert(key)(String(value ?? '')) }); }
      // A sealed value is never quoted, not even its start.
      catch { skipped.push({ row: key, reason: `not a valid value${sealed.has(key) ? '' : `: ${JSON.stringify(value.slice(0, 40))}`}; the default applies` }); }
    }
    return [{ table: 'settings', key: ['key'], json: ['value'], sourceRows: found.length, rows, skipped }];
  },
};
