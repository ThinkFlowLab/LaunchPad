import type { Store } from '../storage/database.js';
import { historyData } from '../storage/payloads.js';
import { contentHash, validateCandidateRef, type CandidateRef } from './protocol.js';
import { roundHistoryFloor } from './nomination.js';

function stageHash(value: unknown) {
  const canonical = (item: any): any =>
    Array.isArray(item)
      ? item.map(canonical)
      : item && typeof item === 'object'
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, canonical(item[key])]))
        : item;
  return contentHash(canonical(value));
}

export function candidateKey(candidate: CandidateRef | null) {
  if (!candidate) return 'source';
  const { ref: _ref, ...version } = validateCandidateRef(candidate);
  return stageHash(version);
}

/**
 * The recorded body of the latest completed dev run of the task's current contract revision since `floor` (the round's
 * first timeline id), or null. A run's `ended` event names its timeline row as `task_history:<id>`.
 */
export async function latestDevCompletion(s: Store, taskId: string, floor: number): Promise<any> {
  const [row] = await s.pg.sql`SELECT h.data FROM role_run_events e JOIN task_runs r ON r.id=e.run_id
     JOIN task_history h ON h.id=CASE WHEN e.history_ref ~ '^task_history:[0-9]+$' THEN substr(e.history_ref,14)::bigint END
     WHERE e.task_id=${taskId} AND h.id>${floor} AND e.type='ended' AND e.category='completed' AND r.role='dev' AND r.revision=(SELECT revision FROM task_records WHERE task_id=e.task_id)
     ORDER BY h.id DESC LIMIT 1`;
  return row ? JSON.parse(await historyData(s, row)).data : null;
}

export async function latestRoleCandidate(s: Store, taskId: string): Promise<CandidateRef | null> {
  return (await latestDevCompletion(s, taskId, await roundHistoryFloor(s, taskId)))?.candidate_ref ?? null;
}

export async function deliveryType(s: Store, taskId: string, candidate?: CandidateRef | null): Promise<'code' | 'artifact' | 'no_changes'> {
  const [found] = await s.pg.sql`SELECT t.kind, r.contract->'endpoint' AS endpoint FROM tasks t JOIN task_records r ON r.task_id=t.id WHERE t.id=${taskId}`;
  if (!found) throw new Error('task_not_found');
  if (candidate?.kind === 'no_changes') return 'no_changes';
  return String(found.kind ?? '').startsWith('development.') || ['code', 'pull_request', 'pr', 'reviewable_pull_request'].includes(found.endpoint as string) ? 'code' : 'artifact';
}

export function artifactCandidate(result: any, treeHash: string | null, revision: number, reference: string, taskKind = ''): CandidateRef {
  let body = result;
  if (taskKind.startsWith('review.') || taskKind.startsWith('workflow.')) {
    const { reviewed_sha: _a, coverage: _b, object_hash: _c, pull_request: _d, ...content } = result;
    body = { ...content, ...(Array.isArray(content.findings) ? { findings: content.findings.map(({ id: _id, ...finding }: any) => finding) } : {}) };
  }
  return { kind: 'artifact', ref: reference, revision: 'contract:revision:' + revision, content_hash: contentHash({ result: body, tree_hash: treeHash }) };
}

export function deliveryCandidate(candidate: any, taskKind = ''): CandidateRef | null {
  if (!candidate) return null;
  const unchanged = candidate.artifacts.find((a: any) => a.content?.status === 'no_changes');
  if (unchanged?.content?.source_ref) {
    return { kind: 'no_changes', ref: 'candidate:' + candidate.id, source_ref: unchanged.content.source_ref, record_hash: contentHash({ source_ref: unchanged.content.source_ref, tree_hash: unchanged.version }) };
  }
  const files = candidate.artifacts.find((a: any) => ['code', 'files'].includes(a.kind));
  const report = candidate.artifacts.find((a: any) => a.kind === 'report');
  if (report) return artifactCandidate(report.content, files?.version ?? null, candidate.revision, 'candidate:' + candidate.id, taskKind);
  const commit = files?.content?.local_sha ?? files?.content?.sha;
  if (/^[a-f0-9]{40}$/.test(commit ?? '') && /^[a-f0-9]{40}$/.test(files?.version ?? '')) {
    return { kind: 'code', ref: 'candidate:' + candidate.id, commit_sha: commit, tree_hash: files.version };
  }
  return artifactCandidate(candidate.claims, null, candidate.revision, 'candidate:' + candidate.id, taskKind);
}
