import { lockProjectConfiguration, readPolicy, writePolicy } from '../projects/repo/configuration.js';
import { readRepository } from '../tasks/repo/reads.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import type { Store, Row } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { type Actor, repository } from '../app/auth.js';
import { fail, fields, HttpError, type Json } from '../core/security.js';
import { GitHub, repositoryTree } from '../github/client.js';
import { type Mirror } from '../agent/git-cache.js';
import { Redactor } from '../agent/common.js';
import type { Manager } from '../projects/service.js';
import { importBotRules, importPending, importRepository, importedComputer } from './imported.js';
import { oldRows } from '../tasks/repo/shape.js';

// The scenario rules are the Markdown files in docs/prompts, read once at startup so the documented text and the
// text the model receives cannot drift apart. The runtime image copies that directory next to dist.
//
// Rules are role configuration (#935): the Manager prompt's sections (their console layer is policies.rule_overrides,
// kept equal to them), the review and development labels as project settings, and the project computer. The keys below
// still name the .bot/ files these sections replaced, as identifiers only: repositories' .bot/ files are no longer read.
// They were imported once at the upgrade (see imported.ts); a repository that still has them is told they can go.
const prompt = (name: string) => readFileSync(resolve(import.meta.dirname, '../../docs/prompts', name), 'utf8');
export const defaults: Record<string, string> = {
  '.bot/guide.md': 'Act on the stated Issue or PR. Inspect relevant code and tests. Keep conclusions concise and evidence-based. Never invent test results. GitHub publication and authorization belong to the control plane. Merge PRs only as the auto-merge policy allows; never expose credentials.',
  '.bot/rules/labels.md': prompt('labels.md'),
  '.bot/rules/issue-review.md': prompt('issue-review.md'),
  '.bot/rules/pr-review.md': prompt('pr-review.md'),
  '.bot/rules/issue-development.md': prompt('issue-development.md'),
  '.bot/computer.yaml': '{}\n'
};
/** Paths under `.agents/skills/` (the repository skill directory). */
export const skillTreePath = (path: string) => path === '.agents/skills' || path.startsWith('.agents/skills/');
/** Paths whose change alters how collaborating agents work on this repository once merged (.bot/ is no longer read, #935). */
export const behaviorPath = (path: string) =>
  skillTreePath(path) || path === '.pi/skills' || path.startsWith('.pi/skills/') || path === 'AGENTS.md' || path === 'CLAUDE.md';
export const maxSkillFiles = 256, maxSkillFileBytes = 512 * 1024, maxSkillTotalBytes = 1024 * 1024;
// The number of SKILL.md files is not a run gate (#532): skills are optional working material read on demand, so a
// repository with more than 32 of them must keep running. The file and byte bounds below still bound the bundle.
export const safeSkillSubpath = (sub: string) =>
  sub.length > 0 && sub.length <= 220 && !sub.startsWith('/') && !sub.endsWith('/') && !sub.includes('\\') && !sub.includes('\0')
  && !sub.split('/').some(part => !part || part === '.' || part === '..');
export const skillEntryPath = (path: string) =>
  path.startsWith('.agents/skills/') && safeSkillSubpath(path.slice('.agents/skills/'.length)) && /^(?:[^/]+\/)+SKILL\.md$/.test(path.slice('.agents/skills/'.length));
export const skillFilePath = (path: string) =>
  path.startsWith('.agents/skills/') && safeSkillSubpath(path.slice('.agents/skills/'.length)) && path.slice('.agents/skills/'.length).includes('/');
/** A retired .bot/ file: listed (never read) so the project page can say it was imported and can be deleted. */
export const retiredPath = (path: string) => path.startsWith('.bot/');
// Skills and rule texts are sent with the task as written, within per-file and bundle bounds so runner startup payloads stay bounded.
// A skill error names the file, so the person who has to fix it knows which one.
const ruleError = (code: string, detail: string): never => { throw Object.assign(new HttpError(400, code), { detail }); };
// Skill errors a person has to fix; a task that meets one waits for configuration instead of failing.
export const ruleErrors = new Set(['invalid_skill_file', 'invalid_rule_content', 'too_many_bot_skills', 'unsafe_skill_file', 'skill_file_too_large']);
// The fields of the project computer spec (and of the .bot/computer.yaml files imported into it).
export const computerKeys = ['cpus', 'memory_mb', 'pids', 'tmp_mb', 'egress', 'packages', 'env', 'setup_script'];
// The resource values that were fixed before a super administrator could change the defaults.
const builtinResources: Record<string, number> = { cpus: 2, memory_mb: 4096, pids: 1024, tmp_mb: 1024 };
// The console layer taken from a computer the manager describes: strictly the project's own overlay (never merged global
// defaults). Falls back to top-level fields for older managers/mocks that do not report `live.own`.
export function ownComputer(live: any): Record<string, unknown> {
  if (live?.own && typeof live.own === 'object') {
    const own = live.own as Record<string, unknown>;
    return Object.fromEntries(computerKeys.filter(key => own[key] !== undefined).map(key => [key, own[key]]));
  }
  return Object.fromEntries(computerKeys.filter(key => live?.[key] !== undefined && !live.inherited?.includes(key)).map(key => [key, live[key]]));
}
/** The project's saved console spec (computer_console_specs, PostgreSQL), locked for the caller's transaction when asked. */
async function savedConsoleSpec(sql: Queryable, id: string, lock = false): Promise<{ spec: string; spec_revision: number } | undefined> {
  const [row] = await sql`SELECT spec,spec_revision FROM computer_console_specs WHERE repository_id=${id} ${lock ? sql`FOR UPDATE` : sql``}`;
  return row ? { spec: String(row.spec), spec_revision: Number(row.spec_revision) } : undefined;
}
/** Commits a project's own console spec layer together with the manager's monotonic spec_revision (never moved back). */
export async function saveConsoleComputer(store: Store, id: string, spec: Record<string, unknown>, specRevision?: number): Promise<void> {
  const revision = typeof specRevision === 'number' && Number.isFinite(specRevision) ? Math.trunc(specRevision) : null;
  await store.pg.sql`INSERT INTO computer_console_specs AS c (repository_id,spec,spec_revision) VALUES(${id},${JSON.stringify(spec)},${revision ?? 0})
    ON CONFLICT(repository_id) DO UPDATE SET spec=excluded.spec,
      spec_revision=CASE WHEN ${revision}::integer IS NULL THEN c.spec_revision ELSE greatest(c.spec_revision,${revision}::integer) END`;
}
function mergeImportedIntoOwn(liveOwn: Record<string, unknown>, imported: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...liveOwn };
  for (const [key, impVal] of Object.entries(imported)) {
    if (key === 'packages') {
      const ownPkgs = Array.isArray(liveOwn.packages) ? liveOwn.packages : [];
      const impPkgs = Array.isArray(impVal) ? impVal : [];
      merged.packages = [...new Set([...ownPkgs, ...impPkgs])].sort();
    } else if (key === 'env') {
      const ownEnv = liveOwn.env && typeof liveOwn.env === 'object' && !Array.isArray(liveOwn.env) ? liveOwn.env as Record<string, unknown> : {};
      const impEnv = impVal && typeof impVal === 'object' && !Array.isArray(impVal) ? impVal as Record<string, unknown> : {};
      merged.env = { ...impEnv, ...ownEnv };
    } else if (key === 'setup_script') {
      const ownScript = typeof liveOwn.setup_script === 'string' ? liveOwn.setup_script : '';
      if (!ownScript.trim() && typeof impVal === 'string' && impVal.trim()) merged.setup_script = impVal;
    } else if (liveOwn[key] === undefined) {
      merged[key] = impVal;
    }
  }
  return merged;
}
function remainingImportedComputer(liveOwn: Record<string, unknown>, imported: Record<string, unknown>, explicitKeys?: Set<string>): Record<string, unknown> {
  const remaining: Record<string, unknown> = {};
  for (const [key, impVal] of Object.entries(imported)) {
    if (explicitKeys?.has(key)) continue;
    if (key === 'packages') {
      const ownSet = new Set(Array.isArray(liveOwn.packages) ? liveOwn.packages : []);
      const missing = (Array.isArray(impVal) ? impVal : []).filter(pkg => !ownSet.has(pkg));
      if (missing.length) remaining.packages = missing;
    } else if (key === 'env') {
      const ownEnv = liveOwn.env && typeof liveOwn.env === 'object' && !Array.isArray(liveOwn.env) ? liveOwn.env as Record<string, unknown> : {};
      const impEnv = impVal && typeof impVal === 'object' && !Array.isArray(impVal) ? impVal as Record<string, unknown> : {};
      const missingEnv = Object.fromEntries(Object.entries(impEnv).filter(([k]) => !Object.hasOwn(ownEnv, k)));
      if (Object.keys(missingEnv).length) remaining.env = missingEnv;
    } else if (key === 'setup_script') {
      const ownScript = typeof liveOwn.setup_script === 'string' ? liveOwn.setup_script : '';
      if (!ownScript.trim() && typeof impVal === 'string' && impVal.trim()) remaining.setup_script = impVal;
    } else if (liveOwn[key] === undefined) {
      remaining[key] = impVal;
    }
  }
  return remaining;
}
async function clearSatisfiedImportedComputer(store: Store, id: string, liveOwn: Record<string, unknown>, explicitKeys?: Set<string>): Promise<void> {
  const imported = await importedComputer(store, id) ?? {};
  if (!Object.keys(imported).length) return;
  const remaining = remainingImportedComputer(liveOwn, imported, explicitKeys);
  await store.pg.sql`UPDATE rule_imports SET computer=${Object.keys(remaining).length ? JSON.stringify(remaining) : null} WHERE repository_id=${id}`;
}
/**
 * Reconciles computer_console_specs when an asynchronous configure (from console or management assistant) finishes on
 * the manager and advances `live.spec_revision`. Merges element-wise (manager's applied own fields win; imported-only
 * packages/env keys/absent scalars are preserved) so neither unapplied `.bot/computer.yaml` imports nor already-applied
 * project extras are ever silently dropped, and clears `rule_imports.computer` per satisfied package/key.
 */
export async function syncConsoleComputer(store: Store, id: string, live: any, knownSpecRevision?: number): Promise<void> {
  if (!live || typeof live !== 'object' || !live.own || typeof live.spec_revision !== 'number') return;
  if (['queued', 'building', 'cancelling'].includes(String(live.build?.state || ''))) return;
  // A cheap read first: most reads find the spec up to date and take no lock.
  const currentRev = knownSpecRevision ?? Number((await savedConsoleSpec(store.pg.sql, id))?.spec_revision ?? 0);
  if (live.spec_revision <= currentRev) return;
  // The spec row is locked while the manager's revision is merged, so two reconciles of one project run one after the other.
  await store.pg.transaction(async sql => {
  const row = await savedConsoleSpec(sql, id, true);
  const savedRev = Number(row?.spec_revision ?? 0);
  if (live.spec_revision > savedRev) {
    const liveOwn = ownComputer(live);
    const imported = await importedComputer(store, id) ?? {};
    const base: Record<string, unknown> = row ? JSON.parse(row.spec) : mergeImportedIntoOwn(liveOwn, imported);
    const configuredKeys = Array.isArray(live.configured_keys)
      ? (live.configured_keys as unknown[]).filter((k): k is string => typeof k === 'string' && computerKeys.includes(k as any))
      : null;
    if (configuredKeys && configuredKeys.length) {
      for (const key of configuredKeys) {
        if (liveOwn[key] === undefined) delete base[key];
        else base[key] = liveOwn[key];
      }
      await saveConsoleComputer(store, id, base, live.spec_revision);
      await clearSatisfiedImportedComputer(store, id, liveOwn, new Set(configuredKeys));
    } else {
      const merged = mergeImportedIntoOwn({ ...base, ...liveOwn }, remainingImportedComputer(liveOwn, imported));
      await saveConsoleComputer(store, id, merged, live.spec_revision);
      await clearSatisfiedImportedComputer(store, id, liveOwn);
    }
  }
  });
}
// The project's console computer spec: the saved one, else the computer as the manager has it, with absent
// .bot/computer.yaml fields merged element-wise until that spec is first saved (#935).
export async function consoleComputer(store: Store, id: string, live: any): Promise<Record<string, unknown>> {
  await syncConsoleComputer(store, id, live);
  const row = await savedConsoleSpec(store.pg.sql, id);
  return row ? JSON.parse(row.spec) : mergeImportedIntoOwn(ownComputer(live), await importedComputer(store, id) ?? {});
}
// Saves the console spec the first time a task or the machine page changes the computer; the imported fields join it.
export async function rememberConsoleComputer(store: Store, id: string, live: any): Promise<void> {
  if (await savedConsoleSpec(store.pg.sql, id)) return;
  const spec = await consoleComputer(store, id, live);
  await store.pg.transaction(async sql => {
    // consoleComputer() may have already inserted the row via syncConsoleComputer() when live.spec_revision > 0, and a
    // concurrent save may have too: the first spec stays. Either way `computer_console_specs` now durably owns the merged
    // imported fields, so `rule_imports.computer` can clear.
    const rev = typeof live?.spec_revision === 'number' ? Math.trunc(live.spec_revision) : 0;
    await sql`INSERT INTO computer_console_specs(repository_id,spec,spec_revision) VALUES(${id},${JSON.stringify(spec)},${rev}) ON CONFLICT(repository_id) DO NOTHING`;
    await sql`UPDATE rule_imports SET computer=NULL WHERE repository_id=${id}`;
  });
}
function canonicalComputerValue(key: string, value: unknown): unknown {
  if (key === 'packages') return [...new Set(Array.isArray(value) ? value : [])].sort();
  if (key === 'setup_script') return typeof value === 'string' ? value : '';
  if (key === 'env') {
    const obj = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
    return Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]]));
  }
  return value;
}
// What applying the rules sends to the manager: the effective computer, plus null for every resource the computer still
// sets as its own although the console no longer does, so that resource follows the global default again. Empty when
// the computer already matches (comparing against the project's own overlay `live.own`, never merged global defaults).
export function computerRequest(effective: Record<string, unknown>, live: any): Record<string, unknown> | null {
  // Never interrupt or revert an asynchronous precompiled image build that is currently queued or running.
  if (['queued', 'building', 'cancelling'].includes(String(live?.build?.state || ''))) return null;
  const baseline = live?.own && typeof live.own === 'object' ? live.own : live;
  const dropped = Array.isArray(live?.inherited) ? Object.keys(builtinResources).filter(key => effective[key] === undefined && live[key] !== undefined && !live.inherited.includes(key)) : [];
  const changed = dropped.length || Object.entries(effective).some(([key, value]) => {
    if (key === 'egress' && live?.own && baseline?.egress === undefined && value === live?.egress) return false;
    return JSON.stringify(canonicalComputerValue(key, baseline?.[key])) !== JSON.stringify(canonicalComputerValue(key, value));
  });
  return changed ? { ...effective, ...Object.fromEntries(dropped.map(key => [key, null])) } : null;
}
// The project's skills as the agent finds them: a name, what the skill is for (its front matter description, or its first
// line), and where its full text and any companion files are in the task context.
export function parseSkillDescription(markdown: string): string {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1] || '';
  let description = '';
  try { const value = parse(front, { maxAliasCount: 0 }); if (value && typeof value.description === 'string') description = value.description.trim(); } catch {}
  description ||= markdown.replace(/^---[\s\S]*?\n---/, '').split('\n').map(line => line.replace(/^#+\s*/, '').trim()).find(Boolean) || '';
  return description.slice(0, 500);
}
export function skillIndex(rows: { path: string, source: string, effective: string }[]) {
  const allFiles = rows.filter(row => skillFilePath(row.path));
  return rows.filter(row => skillEntryPath(row.path)).map(row => {
    const dir = row.path.slice(0, -'/SKILL.md'.length);
    const name = row.path.slice('.agents/skills/'.length, -'/SKILL.md'.length);
    const supportFiles = allFiles
      .filter(other => other.path !== row.path && other.path.startsWith(dir + '/'))
      .map(other => other.path.slice(dir.length + 1))
      .sort();
    return {
      name,
      description: parseSkillDescription(row.effective),
      file: `skills/${name}/SKILL.md`,
      path: `../context/skills/${name}/SKILL.md`,
      content: row.effective,
      ...(supportFiles.length ? { support_files: supportFiles } : {}),
    };
  });
}
/**
 * The rules a task works with: each rule's console text (its Manager section) or the built-in text, the project
 * computer, the project's skills from the trusted base branch, and the labels from the project settings. `files` are the
 * repository files read for the task: its `.agents/skills/` files, and the names of retired .bot/ files, which are never content.
 */
export function resolveRules(policy: Row, files: Record<string, string>, computer: any = {}, labels: Labels = defaultLabels) {
  const skillEntries = Object.entries(files).filter(([path]) => skillTreePath(path));
  for (const [path] of skillEntries) {
    if (!skillFilePath(path)) ruleError('invalid_skill_file', `${path} 不是合法的 .agents/skills/ 文件路径`);
  }
  // Only the bundle is bounded, not how many skills it holds: more skills never stop a task (#532).
  if (skillEntries.length > maxSkillFiles) ruleError('too_many_bot_skills', `.agents/skills/ 下共有 ${skillEntries.length} 个技能文件，最多 ${maxSkillFiles} 个`);
  // A NUL byte means the file is not text; it is rejected, not read as missing, also when an older version cached it.
  const binary = skillEntries.find(([, content]) => content.includes('\0'));
  if (binary) ruleError('invalid_rule_content', `${binary[0]} 不是文本文件（含 NUL 字节）`);
  let totalBytes = 0;
  for (const [path, content] of skillEntries) {
    const size = Buffer.byteLength(content);
    if (size > maxSkillFileBytes) ruleError('skill_file_too_large', `${path} 超过单文件 512 KiB 上限`);
    totalBytes += size;
    if (totalBytes > maxSkillTotalBytes) ruleError('skill_file_too_large', '.agents/skills/ 文件总大小超过 1 MiB 上限');
  }
  const overrides = JSON.parse(policy?.rule_overrides || '{}'), rows: any[] = [];
  // The existing manager computer is the console layer, not a new resource system.
  const consoleComputer = Object.fromEntries(computerKeys.filter(key => computer[key] !== undefined).map(key => [key, computer[key]]));
  const computerSources: Record<string, string> = Object.fromEntries(Object.keys(consoleComputer).map(key => [key, 'console']));
  for (const [path, builtin] of Object.entries(defaults)) {
    const layers = [{ source: 'builtin', content: builtin }];
    if (path === '.bot/computer.yaml') { if (Object.keys(consoleComputer).length) layers.push({ source: 'console', content: JSON.stringify(consoleComputer, null, 2) }); }
    else if (Object.hasOwn(overrides, path)) layers.push({ source: 'console', content: overrides[path]! });
    rows.push({ path, layers, source: layers.at(-1)!.source, effective: layers.at(-1)!.content });
  }
  for (const [path, content] of skillEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    rows.push({ path, source: 'repository', layers: [{ source: 'repository', content }], effective: content });
  }
  return { files: rows, computer: consoleComputer, computer_sources: computerSources, review_label: labels.review_label, development_label: labels.development_label,
    retired_files: Object.keys(files).filter(retiredPath).sort() };
}
// The bot's review label (empty: none), the development label automatic development waits for (#935), the label the
// bot keeps on an Issue while it develops it (#1047; empty: none), and the label it puts on an Issue that cannot be
// developed automatically without human input or decision (#1215; empty: none), as project settings. A project without
// its own keeps the built-in names; a project saved before a label column existed has NULL there and gets the built-in one.
export interface Labels { review_label: string; development_label: string; developing_label: string; needs_human_label: string }
export const defaultDevelopmentLabel = 'bot-develop', defaultDevelopingLabel = 'bot-developing', defaultNeedsHumanLabel = 'bot-needs-human';
export const defaultLabels: Labels = { review_label: 'bot-reviewed', development_label: defaultDevelopmentLabel, developing_label: defaultDevelopingLabel, needs_human_label: defaultNeedsHumanLabel };
const labelKeys = ['review_label', 'development_label', 'developing_label', 'needs_human_label'] as const;
const labelsOf = (row: Row | undefined): Labels => row ? { review_label: String(row.review_label), development_label: String(row.development_label) || defaultDevelopmentLabel,
  developing_label: row.developing_label == null ? defaultDevelopingLabel : String(row.developing_label),
  needs_human_label: row.needs_human_label == null ? defaultNeedsHumanLabel : String(row.needs_human_label) } : { ...defaultLabels };
export async function projectLabels(store: Store, repositoryId: string): Promise<Labels> {
  const [row] = await store.pg.sql`SELECT review_label,development_label,developing_label,needs_human_label FROM project_labels WHERE repository_id=${repositoryId}`;
  return labelsOf(row);
}
/** A label as GitHub takes it: at most 50 characters, no surrounding space or control characters. Only the development label must be set. */
export function validLabel(value: unknown, key: keyof Labels): string {
  if (typeof value !== 'string' || value.length > 50 || value !== value.trim() || /\p{Cc}/u.test(value) || (key === 'development_label' && !value)) fail(400, 'invalid_label', key);
  return value as string;
}
export async function checkedLabels(store: Store, repositoryId: string, change: Partial<Labels>): Promise<Labels> {
  const next = { ...await projectLabels(store, repositoryId), ...Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)) } as Labels;
  for (const key of labelKeys) validLabel(next[key], key);
  if (next.needs_human_label) {
    const nh = next.needs_human_label.toLowerCase();
    const others = [next.review_label, next.development_label, next.developing_label, 'bot-developed']
      .filter(Boolean)
      .map(name => name.toLowerCase());
    if (others.includes(nh)) fail(400, 'invalid_label', 'needs_human_label');
  }
  return next;
}
/** Saves the change over the project's labels; run it under the project configuration lock, as every settings save is. */
export async function saveLabels(store: Store, repositoryId: string, change: Partial<Labels>): Promise<Labels> {
  const next = await checkedLabels(store, repositoryId, change);
  await store.pg.sql`INSERT INTO project_labels(repository_id,review_label,development_label,developing_label,needs_human_label)
    VALUES(${repositoryId},${next.review_label},${next.development_label},${next.developing_label},${next.needs_human_label}) ON CONFLICT(repository_id)
    DO UPDATE SET review_label=excluded.review_label,development_label=excluded.development_label,developing_label=excluded.developing_label,needs_human_label=excluded.needs_human_label`;
  return next;
}
// The first `key: value` line of a rule text; a JSON string keeps the exact characters. The value ends with its line:
// `key:` alone declares an empty label rather than taking the next line. Only the import reads it, from the .bot/
// files and console rules that declared the labels before they were settings.
export function declaredLabel(text: string, key: string, path: string) {
  const raw = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(text)?.[1]?.trim();
  let label = raw || '';
  try { if (raw?.startsWith('"')) label = JSON.parse(raw); } catch { return ruleError('invalid_bot_label', `${path} 的 ${key} 不是合法的 JSON 字符串`); }
  if (label.length > 50 || label !== label.trim() || /\p{Cc}/u.test(label)) ruleError('invalid_bot_label', `${path} 的 ${key} 不合法（最长 50 个字符，首尾不能有空白，不能含控制字符）`);
  return label;
}
export async function developmentLabel(store: Store, repositoryId: string) {
  return (await projectLabels(store, repositoryId)).development_label;
}
/** The label an Issue carries while the bot develops it (#1047); empty when the project keeps none. */
export async function developingLabel(store: Store, repositoryId: string) {
  return (await projectLabels(store, repositoryId)).developing_label;
}
/** The label an Issue carries when the bot cannot develop it automatically and needs human input or decision (#1215); empty when disabled. */
export async function needsHumanLabel(store: Store, repositoryId: string) {
  return (await projectLabels(store, repositoryId)).needs_human_label;
}
/** The bot's own review, development, developing and needs-human labels: no agent chooses them for a pull request (#845) or an Issue. */
export async function ownLabels(store: Store, repositoryId: string): Promise<string[]> {
  const labels = await projectLabels(store, repositoryId);
  return [labels.review_label, labels.development_label, labels.developing_label, labels.needs_human_label].filter(Boolean);
}
export const rulesUpdateRemoved = '规则文件和它们的控制台覆盖已不再使用：检视、开发和标签的规则改在 Manager 提示词对应的章节（PUT /api/repositories/:id/manager，管理命令 manager.update）和角色配置（管理命令 roles.update）里修改，标签名在项目设置里修改。';
/**
 * The repository files the bot last read for a project (its skills, and the names of retired .bot/ files), or null when
 * it has read none, or when the stored value cannot be read: that is derived data, and the next task or refresh reads
 * the branch again, so a damaged row must not make the project's rules unreadable.
 */
export type CachedRuleFiles = { sha: string; files: Record<string, string>; updated_at: string };
async function readCachedRuleFiles(store: Store, repositoryId: string, trustedOnly: boolean): Promise<CachedRuleFiles | null> {
  const [row] = await store.pg.sql`SELECT sha,files,updated_at,trusted_sha FROM repository_rule_sources WHERE repository_id=${repositoryId}`;
  if (!row || trustedOnly && row.trusted_sha !== row.sha) return null;
  try { const files = JSON.parse(String(row.files)); return files && typeof files === 'object' && !Array.isArray(files) ? { sha: String(row.sha), files, updated_at: (row.updated_at as Date).toISOString() } : null; }
  catch { return null; }
}
export function cachedRuleFiles(store: Store, repositoryId: string): Promise<CachedRuleFiles | null> {
  return readCachedRuleFiles(store, repositoryId, false);
}
/** Returns cached repository rule files only when `RuleService.cache` explicitly recorded `sha` as a verified trusted base-branch snapshot. */
export function trustedCachedRuleFiles(store: Store, repositoryId: string): Promise<CachedRuleFiles | null> {
  return readCachedRuleFiles(store, repositoryId, true);
}
const importReport = (text: unknown) => { try { const value = JSON.parse(String(text)); return value && typeof value === 'object' ? value : {}; } catch { return {}; } };
/** Old review guidance becomes the console rule layer before .bot files are imported. */
async function migrateLegacyReviewGuidance(store: Store): Promise<void> {
  const rows = await store.pg.sql`SELECT repository_id FROM policies WHERE review_instructions<>'' OR review_label<>'' ORDER BY repository_id`;
  for (const { repository_id } of rows) await store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repository_id);
    const row = await readPolicy(store, repository_id);
    if (!row?.review_instructions && !row?.review_label) return;
    const overrides = JSON.parse(row.rule_overrides || '{}');
    if (row.review_instructions) for (const path of ['.bot/rules/issue-review.md', '.bot/rules/pr-review.md'])
      if (!Object.hasOwn(overrides, path)) overrides[path] = (defaults[path]!.trimEnd() + '\n\n' + String(row.review_instructions).trim()).replace(/\n{3,}/g, '\n\n');
    if (row.review_label && !Object.hasOwn(overrides, '.bot/rules/labels.md')) overrides['.bot/rules/labels.md'] = 'review_label: ' + JSON.stringify(row.review_label);
    await writePolicy(store, sql, repository_id, { rule_overrides: JSON.stringify(overrides), review_instructions: '', review_label: '' });
  });
}

export class RuleService {
  constructor(readonly store: Store, readonly manager?: Manager, readonly githubUrl?: string) {
    // The labels, cached rule files and console specs live in PostgreSQL (W9a). The one-time drop of console resources
    // equal to the built-in defaults (`computer.own_resources`) ran on the SQLite file before its import.
    // Historical policies are moved before importing .bot rules. The engine awaits the import before claiming work.
    this.imported = migrateLegacyReviewGuidance(store).then(() => importBotRules(store)).catch(error => console.error('[rules] keeping started tasks on their rules failed:', error));
  }
  readonly imported: Promise<void>;
  consoleComputer(id:string,live:any){return consoleComputer(this.store,id,live);}
  rememberComputer(id:string,live:any){return rememberConsoleComputer(this.store,id,live);}
  /** Records the files read from the trusted base branch at `sha`; only such a row is trusted (trustedCachedRuleFiles). */
  async cache(id: string, sha: string, files: Record<string, string>) {
    await this.store.pg.sql`INSERT INTO repository_rule_sources(repository_id,sha,files,updated_at,trusted_sha) VALUES(${id},${sha},${JSON.stringify(files)},now(),${sha})
      ON CONFLICT(repository_id) DO UPDATE SET sha=excluded.sha,files=excluded.files,updated_at=excluded.updated_at,trusted_sha=excluded.trusted_sha`;
  }
  // The repository's skills at a commit, and the names (never the contents) of retired .bot/ files. A mirror that holds
  // the commit supplies the listing and contents; the files and their checks are the same either way. `repositoryId`
  // names the project the files are read for: one that still waits for its .bot/ import (it had nothing cached at the
  // upgrade) reads those files this once and imports them.
  async fetch(github: GitHub, sha: string, mirror?: Mirror, repositoryId?: string) {
    const listing = mirror?.has(sha) ? await mirror.listing(sha) : null, cached = !!listing;
    const tree = listing ?? await repositoryTree(github, (await github.request('GET', github.path('/git/commits/' + sha))).tree.sha);
    const read = async (file: any) => (cached ? await mirror!.blob(file.sha) : null) ?? Buffer.from((await github.request('GET', github.path('/git/blobs/' + file.sha))).content, 'base64');
    const retired = tree.tree.filter((f: any) => f.type === 'blob' && retiredPath(f.path));
    if (repositoryId !== undefined && await importPending(this.store, repositoryId)) {
      const contents: Record<string, string> = {};
      for (const file of retired.filter((f: any) => Object.hasOwn(defaults, f.path) && ['100644', '100755'].includes(f.mode))) contents[file.path] = (await read(file)).toString('utf8');
      await importRepository(this.store, repositoryId, sha, contents);
    }
    const files: Record<string, string> = Object.fromEntries(retired.slice(0, 50).map((f: any) => [f.path, '']));
    for (const docName of ['AGENTS.md', 'CLAUDE.md']) {
      const rootDoc = tree.tree.find((f: any) => f.path === docName && f.type === 'blob' && ['100644', '100755'].includes(f.mode) && (typeof f.size !== 'number' || f.size <= maxSkillFileBytes));
      if (rootDoc) {
        const docData = await read(rootDoc);
        if (docData.length <= maxSkillFileBytes && !docData.includes(0)) files[docName] = docData.toString('utf8');
      }
    }
    // Strictly inspect only .agents/skills/: never scan or load SKILL.md files from other project directories.
    const underSkills = tree.tree.filter((f: any) => f.type !== 'tree' && skillTreePath(String(f.path ?? '')));
    for (const file of underSkills) {
      if (file.type !== 'blob' || !['100644', '100755'].includes(file.mode)) ruleError('invalid_skill_file', `${file.path} 不是普通文件（符号链接或子模块）`);
      if (file.path === '.agents/skills' || !safeSkillSubpath(String(file.path).slice('.agents/skills/'.length))) ruleError('invalid_skill_file', `${file.path} 不是合法的 .agents/skills/ 文件路径`);
    }
    const skillRoots = underSkills.filter((f: any) => skillEntryPath(f.path));
    const skillDirs = skillRoots.map((f: any) => String(f.path).slice(0, -'/SKILL.md'.length));
    const entries = underSkills.filter((f: any) => skillDirs.some(dir => String(f.path).startsWith(dir + '/')));
    if (entries.length > maxSkillFiles) ruleError('too_many_bot_skills', `.agents/skills/ 下共有 ${entries.length} 个技能文件，最多 ${maxSkillFiles} 个`);
    let totalBytes = 0;
    for (const file of entries) {
      if (typeof file.size === 'number' && file.size > maxSkillFileBytes) ruleError('skill_file_too_large', `${file.path} 超过单文件 512 KiB 上限`);
      const data = await read(file);
      if (data.length > maxSkillFileBytes) ruleError('skill_file_too_large', `${file.path} 超过单文件 512 KiB 上限`);
      totalBytes += data.length;
      if (totalBytes > maxSkillTotalBytes) ruleError('skill_file_too_large', '.agents/skills/ 文件总大小超过 1 MiB 上限');
      if (data.includes(0)) ruleError('invalid_rule_content', `${file.path} 不是文本文件（含 NUL 字节）`);
      files[file.path] = data.toString('utf8');
    }
    return files;
  }
  async view(id: string) {
    await this.imported;
    const saved = await cachedRuleFiles(this.store, id), policy = (await readPolicy(this.store, id))!;
    const env = await this.manager?.call('GET', '/v1/projects/' + id).catch(() => null);
    const [imported] = oldRows(await this.store.pg.sql`SELECT sha,imported_at,report FROM rule_imports WHERE repository_id=${id}`);
    return { ...resolveRules(policy, saved ? saved.files : {}, await this.consoleComputer(id,env?.computer), await projectLabels(this.store, id)), sha: saved?.sha || null, updated_at: saved?.updated_at || null, needs_refresh: !saved,
      imported: imported ? { sha: imported.sha, imported_at: imported.imported_at, ...importReport(imported.report) } : null };
  }
  async api(user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
    const match = /^\/api\/repositories\/([^/]+)\/rules(?:\/(refresh|apply-computer))?$/.exec(url.pathname); if (!match) return undefined;
    const id = match[1]!; repository(this.store, user, id);
    if (method === 'GET' && !match[2]) return { rules: await this.view(id) };
    // The console override editor of the rule files is gone (#935): rules are the Manager prompt's sections and the roles.
    if (method === 'PUT' && !match[2]) throw Object.assign(new HttpError(410, 'rules_update_removed'), { detail: rulesUpdateRemoved });
    if (method === 'POST' && match[2] === 'refresh') {
      fields(input, []); const repo = (await readRepository(this.store, id))!;
      const policy = await readPolicy(this.store, id);
      const github = new GitHub(this.store, repo, new Redactor(), async () => {}, this.githubUrl); await github.connect(false);
      const configuredBranch = String(policy?.base_branch || '').trim();
      let branch = configuredBranch || github.defaultBranch;
      let ref = await github.ref(branch);
      if (!ref && configuredBranch && configuredBranch !== github.defaultBranch) {
        branch = github.defaultBranch;
        ref = await github.ref(branch);
      }
      if (!ref) fail(409, 'repository_has_no_commit');
      await this.cache(id, ref.object.sha, await this.fetch(github, ref.object.sha, undefined, id)); return { rules: await this.view(id) };
    }
    // Applying .bot/computer.yaml at once went with the file (#935): the machine page saves the project computer directly.
    if (method === 'POST' && match[2] === 'apply-computer') throw Object.assign(new HttpError(410, 'rules_update_removed'), { detail: '仓库 .bot/computer.yaml 已不再读取；机器配置在项目「机器」页修改，保存后立即重建虚拟电脑。' });
    return fail(404, 'not_found');
  }
}
