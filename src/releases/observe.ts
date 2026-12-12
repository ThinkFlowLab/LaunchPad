import { readFileSync } from 'node:fs';
import { taskInput } from '../storage/payloads.js';
import { resolve } from 'node:path';
import type { Store, Row } from '../storage/database.js';
import { stop } from '../agent/common.js';
import { fail, randomId } from '../core/security.js';
import { eventTaskActive, registerEventWork } from '../tasks/event-adapters.js';
import { defaultManagerPrompt, readEffectiveManagerPrompt } from '../dispatch/settings.js';
import { lateSchedules } from '../actions/late-schedules.js';
import { recordEvent, registerPostgresDispatchHook } from '../dispatch/store.js';
import { patchReleaseMetadata, readRelease } from './storage.js';
import { runSnapshot } from './actions.js';

const releaseObserveBuiltin = readFileSync(resolve(import.meta.dirname, '../../docs/prompts/release-observe.md'), 'utf8');

// CI observation is a task of the CI observation work type: it runs in the project computer, on a checkout of the release
// commit, like every task. The release page asks for it; the request is an event the Manager decides on, and the finished
// observation is written onto the release record.

// The release record and the run attempt the observation was asked for; anything else ends the task.
async function bound(store: Store, task: Row, input: any): Promise<Row> {
  const row = await readRelease(store, String(input.release_id), String(task.repository_id)), data = row ? JSON.parse(row.data) : null;
  if (!row || data.run_id !== input.run_id || data.run_attempt !== input.run_attempt) return stop('release_attempt_changed', 'cancelled', 'Actions 运行或 attempt 已变化，这次分析不再适用，请重新查看。');
  return row;
}
function submittedJobs(input: any, result: any) {
  const jobs = failedJobs(input.snapshot);
  if (!Array.isArray(result?.job_ids) || result.job_ids.some((id: unknown) => !jobs.some((job: any) => job.id === id)) || typeof result.advice !== 'string')
    return stop('release_observation_invalid', 'failed', '运行分析引用了本次运行之外的 job，已拒绝结果。');
  return jobs.filter((job: any) => result.job_ids.includes(job.id));
}
/**
 * Asks the Manager for an observation of the release's bound run, unless one is running or still being decided. The
 * release records the event (observation_event) until the Manager's decision gives it a task or says why not.
 */
export async function requestObservation(store: Store, row: Row): Promise<void> {
  await store.pg.transaction(async sql => {
    const [current] = await sql`SELECT revision,data FROM project_releases WHERE id=${String(row.id)} FOR UPDATE`;
    if (!current || current.revision !== row.revision) return fail(409, 'release_revision_conflict');
    const data = JSON.parse(String(current.data));
    const [running] = data.observation_task ? await sql`SELECT status FROM tasks WHERE id=${String(data.observation_task)}` : [];
    if (running && eventTaskActive({ status: String(running.status) })) return;
    if (data.observation_event && (await sql`SELECT 1 FROM dispatch_events WHERE event_key=${String(data.observation_event)}
      AND state IN ('pending','dispatching')`).length) return;
    const key = `${row.id}:${data.run_id}:${data.run_attempt}:${randomId()}`, eventKey = `${row.repository_id}:release.observe:${key}`;
    await patchReleaseMetadata(store, String(row.id), { observation_event: eventKey, observation_task: null, observation_error: null },
      (_data, saved) => saved.revision === row.revision);
    await recordEvent(store, { repositoryId: row.repository_id, key: eventKey, type: 'release.manual', source: 'release', summary: `「发版本」页请求 CI 观察：${row.version}`,
      facts: { action: 'observe', release: { version: row.version, target_sha: row.target_sha }, run: { id: data.run_id, attempt: data.run_attempt, url: data.run_url ?? null } },
      options: [{ id: 'observe', work: 'release.observe', title: `CI 观察 ${row.version}`, default: true, hook: 'release.observe', ref: { release_id: row.id, key: eventKey },
        spec: { type: 'event', kind: 'release.observe', key, sha: row.target_sha, input: { release_id: row.id, run_id: data.run_id, run_attempt: data.run_attempt }, summary: `CI 观察 ${row.version}` } }] }, true);
  });
}
// Match the exact request when a decision from the Manager arrives, including when a recovered handoff is replayed.
registerPostgresDispatchHook('release.observe', async (store, action) => {
  const values = action.kind === 'created'
    ? { observation_task: action.taskId, observation_event: null, observation_error: null }
    : { observation_event: null, observation_error: `Manager 没有安排这次分析：${action.reason}。Actions 状态不受影响。` };
  await patchReleaseMetadata(store, String(action.ref.release_id), values, data => data.observation_event === action.ref.key);
});
const failedJobs = (snapshot: any) => (snapshot?.jobs || []).filter((job: any) => job.conclusion && job.conclusion !== 'success');

registerEventWork('release.observe', {
  async prepare(store, github, task, input, redactor) {
    const row = await bound(store, task, input), current = await runSnapshot(github, row);
    if (current.snapshot.id !== input.run_id || current.snapshot.attempt !== input.run_attempt) stop('release_attempt_changed', 'cancelled', 'Actions attempt 已变化，停止本次分析，请刷新后重新查看。');
    const snapshot = redactor.clean(current.snapshot); input.snapshot = snapshot;
    return { sha: row.target_sha, files: { 'run.json': JSON.stringify(snapshot, null, 2) },
      contextFiles: [{ path: '../context/run.json', content: 'The release Actions run to observe, with its jobs and steps as GitHub reports them' }],
      context: { release: { version: row.version, target_sha: row.target_sha }, run: { id: snapshot.id, attempt: snapshot.attempt, url: snapshot.url },
        failed_jobs: failedJobs(snapshot).map((job: any) => ({ id: job.id, name: job.name, conclusion: job.conclusion })),
        work_name: 'CI 观察', work_prompt: await (async () => { const m = (await readEffectiveManagerPrompt(store, String(task.repository_id))).content; return m.trim() !== defaultManagerPrompt.trim() ? `${releaseObserveBuiltin.trimEnd()}\n\n${m}` : releaseObserveBuiltin; })(), late_scheduled_runs: lateSchedules } };
  },
  async validate(store, task, input) { await bound(store, task, input); },
  describeRun(_store, _task, input) {
    return {
      roleLabel: 'CI observation',
      modeInstructions: 'Investigate the release Actions run in ../context/run.json: that run and attempt are the observation target. Read its failed jobs\' logs with read_job_log and inspect relevant repository code, Issues, pull requests or related runs when helpful. You cannot modify code, tags, Releases, Actions or their status. Finish directly with finish_observation (or delegate focused inspection to a worker role first and then call finish_observation).',
      workPayload: {
        release: input.context?.release ?? null,
        run: input.context?.run ?? null,
        failed_jobs: input.context?.failed_jobs ?? null,
      },
      repairErrorCodes: ['release_observation_invalid', 'agent_output_invalid'],
      turnLimit: null,
    };
  },
  checkResult(_store, _task, input, result) { submittedJobs(input, result); },
  async finish(store, task, input, result) {
    const row = await bound(store, task, input), jobs = submittedJobs(input, result);
    const observation = { run_id: input.run_id, attempt: input.run_attempt, url: input.snapshot.url, jobs,
      advice: result.advice, logs: result.read_logs || [], at: new Date().toISOString(), task_id: task.id };
    const saved = await patchReleaseMetadata(store, String(row.id), { observation, observation_error: null, observation_task: null },
      data => data.observation_task === task.id && data.run_id === input.run_id && data.run_attempt === input.run_attempt);
    if (!saved) return stop('release_attempt_changed', 'cancelled', 'Actions 运行或 attempt 已变化，这次分析不再适用，请重新查看。');
    return observation;
  },
  async ended(store, task, code, detail) {
    const input = taskInput(store, task.input);
    await patchReleaseMetadata(store, String(input.release_id),
      { observation_task: null, observation_error: `${detail || '本次分析没有完成'}（${code}），Actions 状态不受影响。` },
      data => data.observation_task === task.id);
  }
});
