import type { Row, Store } from '../storage/database.js';
import { developmentTaskEndpoint } from './endpoints.js';

export interface ReviewTaskClassificationInput {
  kind?: unknown;
  input?: unknown;
  writes?: unknown;
  contractEndpoint?: unknown;
  originExecutorRole?: unknown;
}

/** Parses `task_write_grants.writes` (PostgreSQL jsonb array or JSON string) into string tokens. */
export function parseWritesColumn(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === 'string');
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function parseInputObject(raw: unknown): Record<string, any> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, any> : null;
  } catch {
    return null;
  }
}

/** Development signals rule out both reserved review slots and flat routing for a task.request. */
export function hasDevelopmentSignal({ writes, contractEndpoint, intent, taskType }: {
  writes: readonly string[];
  contractEndpoint: string;
  intent: string;
  taskType: string;
}): boolean {
  return writes.includes('pull_request')
    || contractEndpoint === developmentTaskEndpoint
    || intent === 'development'
    || taskType === 'develop';
}

/**
 * Single authoritative classification of whether a task belongs to the review bucket:
 * - Legacy `review.*` tasks (`review.pr`, `review.issue`) always classify as review.
 * - Generic `task.request` tasks classify as review when they are NOT development/PR-writing tasks
 *   and carry a `review` write grant, review contract/intent/task_type/delivery signal, or explicit
 *   routing to `reviewer`.
 */
export function isReviewTaskRow(meta: ReviewTaskClassificationInput): boolean {
  const kind = String(meta.kind ?? '');
  if (kind.startsWith('review.')) return true;
  if (kind !== 'task.request') return false;

  const writes = parseWritesColumn(meta.writes);
  const parsedInput = parseInputObject(meta.input);
  const contractEndpoint = typeof meta.contractEndpoint === 'string' && meta.contractEndpoint
    ? meta.contractEndpoint
    : typeof parsedInput?.contract?.endpoint === 'string'
      ? parsedInput.contract.endpoint
      : '';
  const intent = typeof parsedInput?.intent === 'string' ? parsedInput.intent : '';
  const taskType = typeof parsedInput?.task_type === 'string' ? parsedInput.task_type : '';
  const delivery = typeof parsedInput?.delivery === 'string' ? parsedInput.delivery : '';
  const executorRole = typeof meta.originExecutorRole === 'string' && meta.originExecutorRole
    ? meta.originExecutorRole
    : typeof parsedInput?.executor_role === 'string' && parsedInput.executor_role
      ? parsedInput.executor_role
      : '';
  const suggestedRole = typeof parsedInput?.suggested_role === 'string' ? parsedInput.suggested_role : '';

  if (hasDevelopmentSignal({ writes, contractEndpoint, intent, taskType })) return false;

  return (
    writes.includes('review')
    || contractEndpoint === 'review'
    || intent === 'review'
    || taskType === 'review'
    || delivery === 'review'
    || executorRole === 'reviewer'
    || suggestedRole === 'reviewer'
  );
}

/** Database-backed review task classification reusing `isReviewTaskRow`. */
export async function isReviewTask(store: Store, task: Row): Promise<boolean> {
  const kind = String(task.kind ?? '');
  if (kind.startsWith('review.')) return true;
  if (kind !== 'task.request') return false;
  const taskId = String(task.id);
  const [meta] = await store.pg.sql`SELECT
    (SELECT writes FROM task_write_grants WHERE task_id=${taskId}) AS writes,
    (SELECT contract->>'endpoint' FROM task_records WHERE task_id=${taskId}) AS contract_endpoint,
    (SELECT executor_role FROM task_origins WHERE task_id=${taskId}) AS origin_executor_role`;
  return isReviewTaskRow({
    kind,
    input: task.input,
    writes: meta?.writes ?? null,
    contractEndpoint: meta?.contract_endpoint ?? null,
    originExecutorRole: meta?.origin_executor_role ?? null,
  });
}
