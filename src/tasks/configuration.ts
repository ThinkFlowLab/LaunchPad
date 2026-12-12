import { readPolicy } from '../projects/repo/configuration.js';
import type { Store, Row } from '../storage/database.js';
import { taskInput } from '../storage/payloads.js';
import { resolveExecutionConfig, storeExecutionConfig, type ExecutionConfigSection } from '../storage/execution-configs.js';
import { readTask } from './repo/tasks.js';
import { selectedModel } from '../agent/model.js';
import { stop, TaskError } from '../agent/common.js';
import { covers, currentCeiling, projectCeiling, withinCeiling } from '../projects/ceiling.js';
import { resolveRules } from '../rules/service.js';
import { liveRoleConfiguration } from '../roles/definition.js';
import { grantedWrites, effectiveWrites } from './grants.js';

export interface TaskPermissions {
  writes: string[];
  workspace: { read: boolean; write: boolean; shell: boolean; notes: boolean };
  github: string[];
  agents: boolean;
}

const fullGithubReads = ['contents', 'issues', 'pull_requests', 'actions', 'checks', 'statuses', 'metadata'];

// The frozen configurations (`task_execution_configs`) live in PostgreSQL; their blobs stay in the trajectory store.
export async function taskConfiguration(store: Store, task: Row, sections?: readonly ExecutionConfigSection[]): Promise<any | null> {
  const [row] = await store.pg.sql`SELECT snapshot FROM task_execution_configs WHERE task_id=${String(task.id ?? '')}`;
  return row ? resolveExecutionConfig(store, JSON.parse(row.snapshot), sections) : null;
}

export async function captureTaskConfiguration(store: Store, id: string): Promise<void> {
  // From PostgreSQL: the caller's transaction may have just created the task.
  const task = await readTask(store, id);
  if (!task) return;
  try {
    await executionModel(store, task);
  } catch (error) {
    if (!(error instanceof TaskError && error.state === 'waiting_configuration')) throw error;
  }
}

/** Capture once per explicitly adopted execution revision. Credentials are sealed, and omitted from public snapshots. */
export async function executionModel(store: Store, task: Row, _kind?: string): Promise<ReturnType<typeof selectedModel>> {
  if (!task.id || !(await store.pg.sql`SELECT 1 FROM tasks WHERE id=${String(task.id)}`).length) return await selectedModel(store, task.repository_id, undefined, await readPolicy(store, task.repository_id) ?? {});
  let config = await taskConfiguration(store, task, []);
  if (!config) {
    const policy = await readPolicy(store, task.repository_id);
    const model = await selectedModel(store, task.repository_id, undefined, policy ?? {});
    const { key, ...metadata } = model;
    config = {
      policy,
      work: String(task.kind ?? 'task.request'),
      permissions: await taskPermissions(store, task),
      roles: await liveRoleConfiguration(store, task.repository_id),
      model: metadata,
      credentials: store.secrets.seal({ value: key }, 'task-model:' + task.id),
    };
    const { snapshot } = await storeExecutionConfig(store, String(task.repository_id), config);
    await store.pg.sql`INSERT INTO task_execution_configs (task_id, revision, snapshot)
      VALUES (${String(task.id)}, ${taskInput(store, task.input).configuration_revision ?? 1}, ${snapshot}) ON CONFLICT DO NOTHING`;
    config = await taskConfiguration(store, task, []);
  }
  const [current] = await store.pg.sql`SELECT * FROM models WHERE id=${config.model.id} AND (repository_id=${String(task.repository_id)}
    OR (repository_id IS NULL AND (NOT models.restricted OR EXISTS
      (SELECT 1 FROM model_projects WHERE model_id=models.id AND repository_id=${String(task.repository_id)}))))`;
  if (!current?.api_key) {
    stop('model_not_configured', 'waiting_configuration', `仓库 ${task.repository_id} 的固定模型已被删除、撤销凭据或撤销共享授权；不会自动切换模型。`);
  }
  const key = String(store.secrets.open(current!.api_key, 'model:' + current!.id).value || '');
  if (current!.version !== config.model.version || current!.api_url !== config.model.url || current!.model_name !== config.model.model) {
    stop('model_configuration_changed', 'waiting_configuration', '固定的执行模型地址或名称已变化，请显式采用新配置。');
  }
  return { ...config.model, key } as ReturnType<typeof selectedModel>;
}

export async function supplementalInstructions(store: Store, task: Row): Promise<string[]> {
  return (await store.pg.sql`SELECT data FROM task_history WHERE task_id=${String(task.id)} AND type='supplemental_instruction' ORDER BY id DESC LIMIT 30`)
    .reverse()
    .map(r => String(JSON.parse(r.data).instruction));
}

export async function trustedTaskRuleFiles(store: Store, task: Row): Promise<{ sha: string | null; files: Record<string, string> } | null> {
  const config = await taskConfiguration(store, task, ['rule_files']);
  if (!config?.rule_files || config.rule_trusted !== true) return null;
  return { sha: config.rule_sha ?? null, files: config.rule_files };
}

export async function executionRuleFiles(
  store: Store,
  task: Row,
  files: Record<string, string>,
  sha: string,
): Promise<Record<string, string>> {
  const config = await taskConfiguration(store, task, ['rule_files', 'rule_overrides']);
  if (!config) return files;
  const save = async () => {
    const { snapshot } = await storeExecutionConfig(store, String(task.repository_id), config);
    await store.pg.sql`UPDATE task_execution_configs SET snapshot=${snapshot} WHERE task_id=${String(task.id)}`;
  };
  if (config.rule_files && config.rule_trusted === true) {
    let updated = false;
    const next = { ...config.rule_files };
    for (const doc of ['AGENTS.md', 'CLAUDE.md']) {
      if (!Object.hasOwn(next, doc) && typeof files[doc] === 'string') {
        next[doc] = files[doc];
        updated = true;
      }
    }
    if (updated) {
      config.rule_files = next;
      await save();
    }
    return config.rule_files;
  }
  resolveRules(config.policy, files);
  config.rule_files = files;
  config.rule_sha = sha;
  config.rule_trusted = true;
  await save();
  return files;
}

function legacyKindWrites(kind: string, input: any): string[] {
  const adapter = typeof input?.event_adapter === 'string' ? input.event_adapter : kind;
  if (kind === 'development.issue' || kind === 'development.pr' || kind === 'task.development') return ['code', 'pull_request'];
  if (kind.startsWith('review.')) return ['reply', 'labels'];
  if (adapter === 'release.notes') return ['release_notes'];
  if (adapter === 'release.observe' || adapter === 'caretaking.evaluate') return [];
  if (kind.startsWith('workflow.')) {
    return Array.isArray(input?.manager?.writes) ? (input.manager.writes as string[]).map(String) : ['reply'];
  }
  return [];
}

/**
 * Effective writes of a task under `capability_ceiling` and `task_write_grants` (#814, #1122).
 * Generic tasks (`task.request`) derive their GitHub deliveries solely from `task_write_grants` bounded by the ceiling and
 * source policies; legacy in-flight rows follow their historical kind bounded by the ceiling.
 */
export async function taskPermissions(store: Store, task: Row): Promise<TaskPermissions> {
  const ceiling = await currentCeiling(store, task.repository_id);
  const input = (() => { try { return taskInput(store, task.input); } catch { return {}; } })();
  const kind = String(task.kind ?? 'task.request');
  const adapter = typeof input?.event_adapter === 'string' ? String(input.event_adapter) : kind;
  const isEventAdapter = ['actions.failures', 'release.notes', 'release.observe', 'caretaking.evaluate'].includes(adapter);
  const isReleaseNotes = adapter === 'release.notes';

  if (await grantedWrites(store, String(task.id ?? ''))) {
    const effective = adapter === 'actions.failures' ? [] : await effectiveWrites(store, task);
    const writes = isEventAdapter
      ? [...effective, ...(isReleaseNotes ? ['release_notes'] : [])]
      : [...(covers(ceiling, 'develop') || effective.includes('pull_request') ? ['code'] : []), ...effective];
    return {
      workspace: { read: true, write: !isEventAdapter && writes.includes('code'), shell: !isReleaseNotes, notes: !isReleaseNotes },
      github: [...fullGithubReads],
      agents: true,
      writes,
    };
  }
  let base = kind === 'task.request' && !isEventAdapter
    ? (covers(ceiling, 'develop') ? ['code'] : [])
    : withinCeiling(ceiling, legacyKindWrites(kind, input));
  const fixed = (await taskConfiguration(store, task, []))?.permissions?.writes;
  if (Array.isArray(fixed)) base = base.filter(w => fixed.includes(w));
  if (Array.isArray(input.manager?.writes)) {
    const managerSet = new Set(input.manager.writes as string[]);
    base = base.filter(w => w === 'code' || managerSet.has(w) || (w === 'issue' && managerSet.has('github')));
  }
  return {
    workspace: { read: true, write: !isEventAdapter && base.includes('code'), shell: !isReleaseNotes, notes: !isReleaseNotes },
    github: [...fullGithubReads],
    agents: true,
    writes: base,
  };
}
