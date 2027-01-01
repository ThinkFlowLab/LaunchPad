import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Store, Row } from '../storage/database.js';
import { fail } from '../core/security.js';
import { checkRules } from './rules.js';
import { liveRoleConfiguration } from '../roles/definition.js';
import { activateActions } from '../actions/storage.js';
import { lockProjectConfiguration, readPolicy, writePolicy } from '../projects/repo/configuration.js';
import {
  invalidateProjectRuleSuggestions,
  syncPolicySwitchesToBuiltinRules,
  syncStandingRulesToUnifiedRules,
} from '../triggers/builtin-rules.js';
import { oldRow } from '../tasks/repo/shape.js';

/**
 * Project configuration of the unified Manager (#1122): one Markdown prompt (its flow and decision rules), project-wide
 * event filters, and standing rules for routine events. Work types (`work_settings`, `writeCatalog`, 11 prompt sections)
 * are retired; delivery rights are governed solely by `capability_ceiling`, `task_write_grants`, and role permissions.
 */
export const defaultManagerPrompt = readFileSync(resolve(import.meta.dirname, '../../docs/prompts/manager-dispatch.md'), 'utf8');
/** How the management assistant explains the Manager's flows and changes them with a before/after flowchart (#1123). */
export const managerFlowInstructions = readFileSync(resolve(import.meta.dirname, '../../docs/prompts/manager-flows.md'), 'utf8');

const json = (text: unknown, fallback: any) => { try { const value = JSON.parse(String(text)); return value ?? fallback; } catch { return fallback; } };
export interface ManagerPrompt { revision: number; content: string; updated_at: string | null; actor: string | null; source: string | null }

export async function readManagerPrompt(store: Store, repositoryId: string): Promise<ManagerPrompt> {
  const [row] = await store.pg.sql`SELECT m.revision,coalesce(d.content,m.content) AS content,m.created_at,m.actor,m.source
    FROM manager_revisions m LEFT JOIN manager_dispatch_prompts d USING(repository_id,revision)
    WHERE m.repository_id=${repositoryId} ORDER BY m.revision DESC LIMIT 1`;
  if (!row) return { revision: 0, content: '', updated_at: null, actor: null, source: null };
  return { revision: Number(row.revision), content: String(row.content), updated_at: String(oldRow(row).created_at), actor: row.actor ?? null, source: String(row.source) };
}

/** The Manager prompt in effect now: the project's saved text when non-empty, else the built-in default prompt. */
export async function readEffectiveManagerPrompt(store: Store, repositoryId: string): Promise<ManagerPrompt> {
  const prompt = await readManagerPrompt(store, repositoryId);
  if (prompt.content.trim()) return prompt;
  const [legacy] = await store.pg.sql`SELECT content FROM manager_dispatch_prompts
    WHERE repository_id=${repositoryId} ORDER BY revision DESC LIMIT 1`;
  return { ...prompt, content: legacy?.content?.trim() ? String(legacy.content) : defaultManagerPrompt };
}

// ---- Event filters ----

export interface EventFilters {
  'issue.opened': boolean; 'issue.updated': boolean; 'issue.mention': boolean; 'issue.labels': string[]; 'issue.development_label': boolean;
  'pull_request.opened': boolean; 'pull_request.synchronize': boolean; 'pull_request.updated': boolean; 'pull_request.mention': boolean; 'pull_request.labels': string[];
  'pull_request.checks_failed': boolean;
  'review.published.issue': boolean; 'review.published.pr': boolean; 'actions.run_failed': boolean;
}
export const dispatchEventTypes = ['issue.opened', 'issue.updated', 'issue.mention', 'issue.labeled', 'issue.linked_pull_request', 'pull_request.opened', 'pull_request.synchronize', 'pull_request.updated',
  'pull_request.mention', 'pull_request.labeled', 'pull_request.checks_failed', 'pull_request.conflicted', 'pull_request.patrol', 'review.published', 'development.stopped', 'development.continuation', 'release.manual', 'actions.run_failed', 'schedule.due'];
export const filterColumns: Record<string, string> = { 'issue.opened': 'review_issues', 'issue.updated': 'review_issue_updates', 'pull_request.opened': 'review_pull_requests',
  'pull_request.synchronize': 'review_pr_updates', 'pull_request.updated': 'review_pr_discussion', 'actions.run_failed': 'actions_failures_enabled' };
const filterFlags = ['issue.mention', 'issue.development_label', 'pull_request.mention', 'pull_request.checks_failed', 'review.published.issue', 'review.published.pr'];

export async function syncEventFilters(store: Store, repositoryId: string, changes: Record<string, unknown>) {
  await store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const policy = await readPolicy(store, repositoryId);
    if (!policy) return;
    const saved = json(policy.event_filters || '{}', {});
    for (const [column, key] of [['review_issue_updates', 'issue.updated'], ['review_pr_discussion', 'pull_request.updated']] as const)
      if (changes[column] !== undefined && typeof saved[key] === 'boolean') saved[key] = !!changes[column];
    await writePolicy(store, sql, repositoryId, { event_filters: JSON.stringify(saved) });
  });
}

/** The event filters of a project's policy row (`readPolicy`). */
export function eventFilters(_store: Store, _repositoryId: string, policy: Row | undefined): EventFilters {
  const saved = json(policy?.event_filters ?? '{}', {}), flag = (key: string, fallback = true) => typeof saved[key] === 'boolean' ? saved[key] : fallback;
  const labels = (key: string) => Array.isArray(saved[key]) ? saved[key].filter((label: unknown) => typeof label === 'string' && label.trim()).map((label: string) => label.trim()) : [];
  const issues = !!policy?.review_issues, pulls = !!policy?.review_pull_requests;
  return {
    'issue.opened': issues, 'issue.updated': flag('issue.updated', issues && !!policy?.review_issue_updates), 'issue.mention': flag('issue.mention', issues), 'issue.labels': labels('issue.labels'),
    'issue.development_label': flag('issue.development_label'), 'pull_request.opened': pulls, 'pull_request.synchronize': !!policy?.review_pr_updates,
    'pull_request.updated': flag('pull_request.updated', pulls && !!policy?.review_pr_discussion), 'pull_request.mention': flag('pull_request.mention', pulls), 'pull_request.labels': labels('pull_request.labels'),
    'pull_request.checks_failed': flag('pull_request.checks_failed', pulls),
    'review.published.issue': flag('review.published.issue'), 'review.published.pr': flag('review.published.pr'), 'actions.run_failed': !!policy?.actions_failures_enabled,
  };
}

export const labelDispatched = (filters: EventFilters, object: 'issue' | 'pull_request', label: string) =>
  filters[`${object}.labels`].some(name => name.toLowerCase() === label.toLowerCase());

export function checkFilters(value: unknown): Partial<EventFilters> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(400, 'invalid_event_filters', 'events');
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key.endsWith('.labels')) {
      if (!['issue.labels', 'pull_request.labels'].includes(key) || !Array.isArray(entry) || entry.length > 30 || entry.some(label => typeof label !== 'string' || !label.trim() || label.length > 50 || /\p{Cc}/u.test(label)))
        fail(400, 'invalid_event_filters', 'events.' + key);
      out[key] = [...new Set((entry as string[]).map(label => label.trim()))];
    } else if ((Object.hasOwn(filterColumns, key) || filterFlags.includes(key)) && typeof entry === 'boolean') out[key] = entry;
    else fail(400, 'invalid_event_filters', 'events.' + key);
  }
  return out as Partial<EventFilters>;
}

export interface ManagerChange { expected_revision: number; content?: string; prompt?: string; events?: unknown; standing_rules?: unknown }

/** Saves one immutable Manager revision atomically: prompt text, event filters and standing rules. */
export async function saveManager(store: Store, repositoryId: string, change: ManagerChange, actor: string | null, source = 'console', importOperation: string | null = null) {
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const policy = await readPolicy(store, repositoryId); if (!policy) return fail(404, 'repository_not_found');
    const current = await readManagerPrompt(store, repositoryId);
    if (!Number.isSafeInteger(change.expected_revision) || change.expected_revision !== current.revision) fail(409, 'manager_revision_conflict', 'expected_revision');
    let content = current.content;
    if (change.prompt !== undefined) {
      if (typeof change.prompt !== 'string' || !change.prompt.trim() || change.prompt.includes('\0') || Buffer.byteLength(change.prompt) > 512 * 1024)
        fail(400, 'invalid_manager_prompt', 'prompt');
      content = change.prompt;
    } else if (change.content !== undefined) {
      if (typeof change.content !== 'string' || change.content.includes('\0') || Buffer.byteLength(change.content) > 512 * 1024)
        fail(400, 'invalid_manager_prompt', 'content');
      content = change.content;
    }
    const filters = change.events === undefined ? undefined : checkFilters(change.events);
    const roleIds = (await liveRoleConfiguration(store, repositoryId)).roles.map(role => role.role_id);
    const standing = change.standing_rules === undefined ? undefined : checkRules(change.standing_rules, dispatchEventTypes, roleIds);
    const saved = json(policy.event_filters || '{}', {});
    const columns: Record<string, number> = {};
    if (filters) for (const [key, value] of Object.entries(filters)) {
      if (Object.hasOwn(filterColumns, key)) columns[filterColumns[key]!] = Number(value);
      if (!Object.hasOwn(filterColumns, key) || ['issue.updated', 'pull_request.updated'].includes(key)) saved[key] = value;
    }
    const updated = { ...columns, event_filters: JSON.stringify(saved) };
    await writePolicy(store, sql, repositoryId, updated);
    if (filters) {
      await syncPolicySwitchesToBuiltinRules(store, sql, repositoryId, { ...policy, ...updated }, Date.now(), [
        ...Object.keys(columns),
        ...Object.keys(filters),
      ]);
    }
    if (filters?.['actions.run_failed'] === true && !policy.actions_failures_enabled) await activateActions(store, repositoryId);
    const revision = current.revision + 1, now = new Date().toISOString();
    await sql`INSERT INTO manager_revisions(repository_id,revision,content,event_filters,source,actor,created_at,import_operation)
      VALUES(${repositoryId},${revision},${content},${JSON.stringify(eventFilters(store, repositoryId, { ...policy, ...updated }))},${source},${actor},${now},${importOperation})`;
    if (change.prompt !== undefined) {
      await sql`INSERT INTO manager_dispatch_prompts(repository_id,revision,content) VALUES(${repositoryId},${revision},${content})`;
    }
    if (standing) {
      await sql`INSERT INTO manager_rules(repository_id,revision,rules) VALUES(${repositoryId},${revision},${JSON.stringify(standing)})`;
      await syncStandingRulesToUnifiedRules(store, sql, repositoryId, standing, revision);
    } else if (change.prompt !== undefined || change.content !== undefined) {
      await invalidateProjectRuleSuggestions(store, repositoryId, 'manager_prompt_updated', { sql });
    }
    return await readManagerPrompt(store, repositoryId);
  });
}
