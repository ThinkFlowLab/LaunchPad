import type { Store } from '../../storage/database.js';
import { historyBodyField, historyBodyTypes, inlineHistoryBytes, storeHistoryBody } from '../../storage/history-bodies.js';
import { historyAppended } from '../../roles/usage-counter.js';

// The task timeline (`task_history`, design/postgresql W2 §4.4). Every row is appended here, in the caller's PostgreSQL
// transaction when it has one, so a state change and the rows that explain it commit together.

export interface HistoryOptions {
  /** The run the row belongs to; by default the task's running run, or its latest run of the kind the type implies. */
  runId?: string | null;
  actor?: string;
  causedBy?: string[];
  /** What the row reports on (`task_tools:<id>`, `audit:<id>`, ...); by default the row itself. */
  sourceRef?: string | null;
  /** ISO time; by default the transaction's. */
  createdAt?: string | null;
  /** The task's project, when the caller has it: bodies over 2 KiB of some types are stored as blobs of the project. */
  repositoryId?: string | null;
}

/** Types whose rows keep the run the writer gave, even none. */
const ownRun = new Set(['acceptance', 'acceptance_staged', 'task_continued']);
/** The run kind a row of `type` belongs to when it names none and no run is running. */
const runKind = (type: string) => ['candidate', 'artifact_checkpoint', 'checkpoint'].includes(type) ? 'execution' : type.startsWith('acceptance') ? 'verification' : 'none';
/** Who a row is attributed to when the writer gave only the framework default. */
const actorOf = (type: string, actor: string) => !['framework', 'legacy_unknown'].includes(actor) ? actor
  : type === 'execution_evidence' ? 'executor' : type.startsWith('acceptance') ? 'verifier' : 'framework';

/**
 * Appends a row (`data` is the JSON text of its body) and returns its id. Appends to one task are serialized by a
 * transaction lock on the task, so a task's rows become visible in id order and `id > cursor` readers never skip one.
 */
export async function appendHistory(store: Store, taskId: string, type: string, data: string, options: HistoryOptions = {}): Promise<number> {
  // Only a body large enough to move to a blob needs the repository, so a small row never reads the task first.
  const external = (historyBodyTypes as readonly string[]).includes(type) && Buffer.byteLength(data) > inlineHistoryBytes;
  const repository = options.repositoryId
    ?? (external ? (await store.pg.sql`SELECT repository_id FROM tasks WHERE id=${taskId}`)[0]?.repository_id : undefined);
  const body = repository ? (await storeHistoryBody(store, String(repository), type, data)).data : data;
  const actor = actorOf(type, options.actor ?? 'framework'), causedBy = JSON.stringify(options.causedBy ?? []);
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:' + taskId}, 0))`;
    const given = options.runId ?? null;
    const [row] = await sql`WITH next AS (SELECT nextval(pg_get_serial_sequence('task_history', 'id')) AS id)
      INSERT INTO task_history (id, task_id, run_id, type, actor, source_ref, caused_by, data, created_at)
      SELECT next.id, ${taskId}, ${ownRun.has(type) ? sql`${given}::text` : sql`coalesce(${given}::text, (SELECT id FROM task_runs
          WHERE task_id = ${taskId} AND (status = 'running' OR kind = ${runKind(type)}) ORDER BY seq DESC LIMIT 1))`},
        ${type}, ${actor}, coalesce(${options.sourceRef ?? null}::text, 'task_history:' || next.id), ${causedBy}::text::jsonb, ${body},
        coalesce(${options.createdAt ?? null}::timestamptz, now())
      FROM next RETURNING id, run_id`;
    // A role instance's budget counts some rows as they are written (src/roles/usage-counter.ts).
    const id = Number(row!.id), runId = row!.run_id === null ? null : String(row!.run_id);
    await store.pg.afterCommit(() => historyAppended(store, id, runId, type, data));
    // A candidate names the run that produced it.
    if (type === 'candidate' && row!.run_id) {
      const candidate = historyBodyField(body, 'id');
      await sql`UPDATE task_runs SET candidate_id = ${candidate === null ? null : String(candidate)} WHERE id = ${row!.run_id}`;
    }
    return Number(row!.id);
  });
}
