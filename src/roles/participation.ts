import type { Store } from '../storage/database.js';
import { roundHistoryFloor } from './nomination.js';

/**
 * Which roles produced results for a task's current candidate (#1250). The candidate is the latest Dev result in the
 * current round; a worker result recorded after it inspected that candidate (an observer run whose candidate changed
 * underneath is rejected in run.ts), one recorded before it saw an earlier version. The Task Manager reads this where
 * it decides on nomination and QA reads the same: facts for their judgment, never a gate.
 */
export async function candidateParticipation(s: Store, taskId: string) {
  const floor = await roundHistoryFloor(s, taskId);
  const rows = (await s.pg.sql`SELECT id,task_history_field(data,'role') AS role FROM task_history WHERE task_id=${taskId} AND id>${floor} AND type='role_result' ORDER BY id`)
    .filter(row => typeof row.role === 'string' && !['manager', 'qa'].includes(row.role));
  if (!rows.length) return undefined;
  const dev = rows.filter(row => row.role === 'dev'), candidate = dev.at(-1);
  const after = candidate ? rows.filter(row => row.id > candidate.id && row.role !== 'dev') : [];
  const inspected = [...new Set(after.map(row => String(row.role)))];
  const earlier = [...new Set(rows.filter(row => row.role !== 'dev' && (!candidate || row.id < candidate.id)).map(row => String(row.role)))]
    .filter(role => !inspected.includes(role));
  const list = (roles: string[]) => roles.join(' and ');
  const summary = !candidate ? `no dev result in this task; results from ${list(earlier)}`
    : inspected.length ? `dev, then ${list(inspected)} on this candidate`
    : earlier.length ? `dev only on this candidate: ${list(earlier)} inspected an earlier candidate, not this one`
    : 'dev only: no independent role inspected this candidate';
  return {
    candidate_ref: candidate ? 'task_history:' + candidate.id : null,
    dev_results: dev.length,
    inspected_by: inspected.map(role => ({ role, ref: 'task_history:' + after.filter(row => row.role === role).at(-1)!.id })),
    earlier_candidates_only: earlier,
    summary,
  };
}

/**
 * The same facts for QA: what the Task Manager nominated with, and its note on the checks, while that nomination is newer
 * than the latest worker result in the current round. A task without a nomination (a single executing role) reads its own results.
 */
export async function acceptanceParticipation(s: Store, taskId: string) {
  const floor = await roundHistoryFloor(s, taskId);
  const current = await candidateParticipation(s, taskId);
  const [row] = await s.pg.sql`SELECT id,type,data FROM task_history WHERE task_id=${taskId} AND id>${floor} AND type IN ('delivery_nominated','manager_direct_delivery','flat_role_direct_delivery') ORDER BY id DESC LIMIT 1`;
  const latest = (await s.pg.sql`SELECT max(id) AS id FROM task_history WHERE task_id=${taskId} AND id>${floor} AND type='role_result' AND task_history_field(data,'role') NOT IN ('manager','qa')`)[0]?.id;
  if (!row || (latest != null && Number(row.id) < Number(latest))) return current;
  const data = JSON.parse(String(row.data));
  if (row.type === 'manager_direct_delivery' || row.type === 'flat_role_direct_delivery') {
    const facts = data.candidate_participation ?? current;
    return {
      ...(facts ?? {}),
      ...(row.type === 'flat_role_direct_delivery'
        ? { flat_role_direct_delivery: true, ...(typeof data.role === 'string' ? { flat_role: data.role } : {}) }
        : { direct_manager_delivery: true }),
      ...(typeof data.tool === 'string' ? { delivery_tool: data.tool } : {}),
    };
  }
  const facts = data.candidate_participation ?? current;
  return facts || data.checks_note ? { ...(facts ?? {}), ...(data.checks_note ? { checks_note: data.checks_note } : {}) } : undefined;
}
