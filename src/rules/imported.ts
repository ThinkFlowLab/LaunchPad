import { lockProjectConfiguration, patchPolicy, readPolicy } from '../projects/repo/configuration.js';
import { parse } from 'yaml';
import type { Store } from '../storage/database.js';
import { resolveExecutionConfig, storeExecutionConfig } from '../storage/execution-configs.js';
import { readManagerPrompt, saveManager } from '../dispatch/settings.js';
import { computerKeys, declaredLabel, defaultLabels, defaults, retiredPath, type Labels } from './service.js';

const legacyRuleSections = [
  { id: 'guide', title: '行为指南', rule: '.bot/guide.md' },
  { id: 'review.issue', title: 'Issue 检视规则', rule: '.bot/rules/issue-review.md' },
  { id: 'review.pr', title: 'PR 检视规则', rule: '.bot/rules/pr-review.md' },
  { id: 'development', title: '开发与 Bot PR 跟进规则', rule: '.bot/rules/issue-development.md' },
  { id: 'labels', title: '标签规则', rule: '.bot/rules/labels.md' },
] as const;

/**
 * The upgrade that retires the repositories' .bot/ files (#935). Once per project, the layer that took effect before
 * becomes role configuration, so the project behaves as before:
 *
 * - a .bot/ rule file the repository had (it won over the console and the built-in text) becomes its Manager section,
 *   opened by a line naming the file and the commit it came from; sections without a repository file keep their text;
 * - the review label and the development label become project settings, from the layer that declared them, and their
 *   declaration line leaves the section text;
 * - the repository's .bot/computer.yaml is merged into the project computer field by field, as tasks applied it. A
 *   project without a saved console spec keeps the fields in rule_imports.computer until its spec is first saved
 *   (rememberConsoleComputer), so the next prepare or machine save applies them on top of the live computer.
 *
 * It reads the files as the bot last read them for a task (repository_rule_sources). A project with nothing cached is
 * imported the first time the bot reads its repository afterwards (importRepository), from that commit. Each project
 * gets a report (rule_imports) and an audit entry; tasks already under way keep the rule texts they started with. After
 * that the bot never reads .bot/ contents again: a project added later starts from the built-in texts.
 */
// The labels .bot/ files could declare: the developing label (#1047) came after them.
type ImportedLabels = Pick<Labels, 'review_label' | 'development_label'>;
export interface ImportReport { files: string[]; sections: string[]; labels: ImportedLabels; computer: string[]; warnings: string[] }
const terminal = ['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded'];

/**
 * Imports every project's .bot/ rules once, in PostgreSQL. Its work is done when it returns; tasks already under way keep
 * the rule texts they started with through their execution configurations, which also live in PostgreSQL.
 */
export async function importBotRules(store: Store): Promise<void> {
  if (store.settings.get('rules.bot_imported') !== undefined) return;
  const sql = store.pg.sql;
  for (const policy of await sql`SELECT repository_id FROM policies ORDER BY repository_id`) {
    const id = String(policy.repository_id), [cached] = await sql`SELECT sha,files FROM repository_rule_sources WHERE repository_id=${id}`;
    if ((await sql`SELECT 1 FROM rule_imports WHERE repository_id=${id} AND pending=0`).length) continue;
    if (!cached) await sql`INSERT INTO rule_imports(repository_id,sha,imported_at,pending,report,computer) VALUES(${id},NULL,NULL,1,${JSON.stringify(emptyReport())},NULL)
      ON CONFLICT(repository_id) DO NOTHING`;
    else {
      const texts = await importFiles(store, id, String(cached.sha), String(cached.files));
      if (texts) await keepStartedTasks(store, id, texts);
    }
  }
  await store.settings.setIfAbsent('rules.bot_imported', new Date().toISOString());
}

/** Whether the project still waits for its one import: it had no cached files at the upgrade. */
/** The .bot/computer.yaml fields a project without a saved console spec still has to take into it (null: none). */
export async function importedComputer(store: Store, repositoryId: string): Promise<Record<string, unknown> | null> {
  const [row] = await store.pg.sql`SELECT computer FROM rule_imports WHERE repository_id=${repositoryId} AND computer IS NOT NULL`;
  try { const value = row ? JSON.parse(String(row.computer)) : null; return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; }
}

export async function importPending(store: Store, repositoryId: string): Promise<boolean> {
  return (await store.pg.sql`SELECT 1 FROM rule_imports WHERE repository_id=${repositoryId} AND pending=1`).length > 0;
}

/** The pending import of one project, from the .bot/ files at the commit the bot reads first after the upgrade. */
export async function importRepository(store: Store, repositoryId: string, sha: string, files: Record<string, string>): Promise<void> {
  const texts = await importPending(store, repositoryId) ? await importFiles(store, repositoryId, sha, JSON.stringify(files)) : null;
  if (texts) await keepStartedTasks(store, repositoryId, texts);
}

const emptyReport = (): ImportReport => ({ files: [], sections: [], labels: { review_label: defaultLabels.review_label, development_label: defaultLabels.development_label }, computer: [], warnings: [] });

// One project's import, from the files as JSON text. Whatever goes wrong in one project (a stored value that is not valid
// JSON, a save the Manager prompt refuses) rolls back that project only: it keeps its console and built-in rules, and its
// report says so instead of listing what was rolled back. The startup never stops on it. Returns the rule texts the
// project's tasks under way keep (keepStartedTasks), or null when the import rolled back.
async function importFiles(store: Store, id: string, sha: string, filesJson: string): Promise<Record<string, string> | null> {
  let report = emptyReport(), computer: Record<string, unknown> | null = null, texts: Record<string, string> | null = null;
  try {
    const attempt = emptyReport(), files = JSON.parse(filesJson);
    computer = await store.pg.transaction(async sql => {
      await lockProjectConfiguration(sql, id);
      return await importProject(store, id, files, sha, attempt);
    });
    report = attempt; texts = ruleTexts(files);
  } catch (error) {
    report.warnings.push(`导入失败，沿用控制台和内置规则：${error instanceof Error ? error.message : String(error)}`);
  }
  await store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, id);
    // What the repository still has is listed by name only.
    const [cached] = await sql`SELECT files FROM repository_rule_sources WHERE repository_id=${id} FOR UPDATE`;
    // A cache that cannot be read is dropped: the project reads as not yet read, and the next task or refresh reads the
    // branch again. The report says so.
    if (cached) {
      let files: string | null = null;
      try { files = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(cached.files) as Record<string, string>).map(([path, content]) => [path, retiredPath(path) ? '' : content]))); }
      catch { report.warnings.push('缓存的仓库文件无法读取，已清除，下次读取默认分支时重新获取'); }
      if (files === null) await sql`DELETE FROM repository_rule_sources WHERE repository_id=${id}`;
      else await sql`UPDATE repository_rule_sources SET files=${files} WHERE repository_id=${id}`;
    }
    await sql`INSERT INTO rule_imports(repository_id,sha,imported_at,pending,report,computer) VALUES(${id},${sha},now(),0,${JSON.stringify(report)},${computer ? JSON.stringify(computer) : null})
      ON CONFLICT(repository_id) DO UPDATE SET sha=excluded.sha,imported_at=excluded.imported_at,pending=0,report=excluded.report,computer=excluded.computer`;
  });
  store.audit('system', 'rules.imported', report.files.join(', ') || 'none', id);
  return texts;
}

async function importProject(store: Store, id: string, files: Record<string, string>, sha: string, report: ImportReport): Promise<Record<string, unknown> | null> {
  let computer: Record<string, unknown> | null = null;
  // A repository file took effect when it existed, also when it was empty.
  const repository = (path: string) => Object.hasOwn(files, path) && typeof files[path] === 'string' ? files[path]! : null;
  const policy = await readPolicy(store, id);
  const overrides = JSON.parse(policy?.rule_overrides || '{}');
  // The text a rule section took effect with when the project had its own: the repository file, else the console text.
  // The built-in texts no longer declare labels; a project on them keeps the built-in names.
  const own = (path: string) => repository(path) ?? (Object.hasOwn(overrides, path) ? String(overrides[path]) : null);
  // Labels: the first declaration line of the layer that took effect, as tasks read them. The line then leaves the
  // section text: the setting is the only place that names the label from now on.
  const declarations: Record<string, keyof ImportedLabels> = { '.bot/rules/labels.md': 'review_label', '.bot/rules/issue-development.md': 'development_label' };
  const line = (key: string) => new RegExp(`^${key}:[ \\t]*.*(?:\\n|$)`, 'm');
  for (const [path, key] of Object.entries(declarations)) {
    const text = own(path); if (text === null) continue;
    try { const label = declaredLabel(text, key, path); report.labels[key] = key === 'development_label' ? label || defaultLabels.development_label : label; }
    catch { report.warnings.push(`${path} 的 ${key} 不合法，使用默认值 ${defaultLabels[key]}`); }
  }
  const current = await readManagerPrompt(store, id);
  const nextOverrides: Record<string, string> = { ...overrides };
  const blocks: string[] = [];
  const write = (section: { id: string; title: string; rule: string }, text: string) => {
    const trimmed = text.trim().replace(/\n{3,}/g, '\n\n');
    nextOverrides[section.rule] = trimmed;
    blocks.push(`## ${section.title}\n\n${trimmed}`);
    report.sections.push(section.id);
  };
  for (const section of legacyRuleSections) {
    const path = section.rule, key = declarations[path], text = repository(path), console = Object.hasOwn(overrides, path) ? String(overrides[path]) : null;
    const plain = (value: string) => key ? value.replace(line(key), '') : value;
    if (text?.includes('\0')) { report.warnings.push(`${path} 不是文本文件，未导入`); continue; }
    if (text !== null) { report.files.push(path); write(section, `由 \`${path}\` 导入（提交 ${sha.slice(0, 7)}）。\n\n${plain(text).trim()}`); }
    else if (console !== null) write(section, plain(console));
  }
  await store.pg.sql`INSERT INTO project_labels(repository_id,review_label,development_label) VALUES(${id},${report.labels.review_label},${report.labels.development_label})
    ON CONFLICT(repository_id) DO NOTHING`;
  const importOperation = 'legacy-rules:' + sha;
  const [alreadyImported] = await store.pg.sql`SELECT 1 FROM manager_revisions WHERE repository_id=${id} AND import_operation=${importOperation}`;
  if (report.sections.length && !alreadyImported) {
    await patchPolicy(store, id, { rule_overrides: JSON.stringify(nextOverrides) });
    const content = [current.content.trim(), ...blocks].filter(Boolean).join('\n\n') + '\n';
    await saveManager(store, id, { expected_revision: current.revision, content }, null, 'upgrade', importOperation);
  }
  // The project computer: the repository file's fields over the console's, as each task applied them.
  const yaml = repository('.bot/computer.yaml');
  if (yaml !== null) {
    try {
      const value = parse(yaml, { maxAliasCount: 0 }) || {};
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not a mapping');
      delete value.max_command_minutes;
      const known = Object.fromEntries(Object.entries(value).filter(([key]) => computerKeys.includes(key)));
      const ignored = Object.keys(value).filter(key => !computerKeys.includes(key));
      if (ignored.length) report.warnings.push(`.bot/computer.yaml 的字段 ${ignored.join('、')} 不受支持，未导入`);
      // Without a saved console spec the console layer is the computer as the manager has it, which may not carry the
      // file's fields yet (no task applied them); a new spec of the file's fields alone would drop the others. They wait
      // in rule_imports.computer and join the spec when it is first saved.
      const [saved] = await store.pg.sql`SELECT spec FROM computer_console_specs WHERE repository_id=${id} FOR UPDATE`;
      if (saved) {
        await store.pg.sql`UPDATE computer_console_specs SET spec=${JSON.stringify({ ...JSON.parse(saved.spec), ...known })} WHERE repository_id=${id}`;
      }
      else if (Object.keys(known).length) computer = known;
      report.files.push('.bot/computer.yaml'); report.computer = Object.keys(known);
    } catch { report.warnings.push('.bot/computer.yaml 不是映射，或含不支持的写法，未导入'); }
  }
  return computer;
}

// The .bot/ rule texts among files (the computer file is merged into the computer, not a text).
const ruleTexts = (files: Record<string, string>) => Object.fromEntries(Object.entries(files)
  .filter(([path, content]) => Object.hasOwn(defaults, path) && path !== '.bot/computer.yaml' && typeof content === 'string' && !content.includes('\0')));

/**
 * Tasks under way keep the rule texts they were going to work with. One that already prepared froze the .bot/ texts it
 * read; one that has not would have read the repository's at its start, which are the texts imported now. Those texts
 * become the console layer of the task's snapshot, which is what rule resolution reads now.
 */
async function keepStartedTasks(store: Store, id: string, imported: Record<string, string>) {
  await store.pg.transaction(async sql => {
    const rows = await sql`SELECT c.task_id,c.snapshot FROM task_execution_configs c JOIN tasks t ON t.id=c.task_id
      WHERE t.repository_id=${id} AND t.status<>ALL(${terminal}) FOR UPDATE OF c`;
    for (const row of rows) {
      let config: any; try { config = JSON.parse(row.snapshot); } catch { continue; }
      resolveExecutionConfig(store, config, ['rule_files', 'rule_overrides']);
      const texts = config.rule_files ? ruleTexts(config.rule_files) : imported;
      if (!config.policy || !Object.keys(texts).length) continue;
      config.policy = { ...config.policy, rule_overrides: JSON.stringify({ ...JSON.parse(config.policy.rule_overrides || '{}'), ...texts }) };
      if (config.rule_files) config.rule_files = Object.fromEntries(Object.entries(config.rule_files as Record<string, string>).map(([path, content]) => [path, retiredPath(path) ? '' : content]));
      const { snapshot } = await storeExecutionConfig(store, id, config);
      await sql`UPDATE task_execution_configs SET snapshot=${snapshot} WHERE task_id=${row.task_id}`;
    }
  });
}
