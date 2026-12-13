import type { Store } from '../storage/database.js';
import { superAdmin, type Actor } from '../app/auth.js';
import { fail, type Json } from '../core/security.js';
import {
  createEvalSet,
  createEvalTask,
  getEvalSet,
  getEvalTask,
  importEvalTaskFromHistory,
  listEvalSets,
  listEvalTasks,
  retireEvalTask,
  updateEvalTask,
} from './service.js';
import { cancelEvalRun, createEvalRun, getEvalRun, getEvalRunReport, getEvalRunResult, listEvalRuns, startEvalRun } from './run-service.js';
import { mineOutcomeEvalTasks } from './outcome-miner.js';
import { EVAL_SPLITS, EVAL_TASK_STATUSES, type EvalSplit, type EvalTaskStatus } from './storage.js';

const setRoute = /^\/api\/eval\/sets\/([A-Za-z0-9_-]{1,120})$/;
const setTasksRoute = /^\/api\/eval\/sets\/([A-Za-z0-9_-]{1,120})\/tasks$/;
const taskRoute = /^\/api\/eval\/tasks\/([A-Za-z0-9_-]{1,120})$/;
const taskRetireRoute = /^\/api\/eval\/tasks\/([A-Za-z0-9_-]{1,120})\/retire$/;
const runsRoute = /^\/api\/eval\/runs$/;
const runRoute = /^\/api\/eval\/runs\/([A-Za-z0-9_-]{1,120})$/;
const runStartRoute = /^\/api\/eval\/runs\/([A-Za-z0-9_-]{1,120})\/start$/;
const runCancelRoute = /^\/api\/eval\/runs\/([A-Za-z0-9_-]{1,120})\/cancel$/;
const runReportRoute = /^\/api\/eval\/runs\/([A-Za-z0-9_-]{1,120})\/report$/;
const runResultRoute = /^\/api\/eval\/run-results\/([A-Za-z0-9_-]{1,120})$/;

function page(raw: string | null, fallback: number, max: number): number {
  if (raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) fail(400, 'invalid_pagination');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > max) fail(400, 'invalid_pagination');
  return value;
}

function splitParam(raw: string | null): EvalSplit | undefined {
  if (!raw) return undefined;
  if (!(EVAL_SPLITS as readonly string[]).includes(raw)) fail(400, 'eval_invalid_split', 'split');
  return raw as EvalSplit;
}

function statusParam(raw: string | null): EvalTaskStatus | undefined {
  if (!raw) return undefined;
  if (!(EVAL_TASK_STATUSES as readonly string[]).includes(raw)) fail(400, 'eval_invalid_status', 'status');
  return raw as EvalTaskStatus;
}

/**
 * Super-admin API for the evaluation task bank and its runs. It is platform infrastructure for
 * RSI, so it is deliberately not exposed to project actors; project owners read results through
 * the console later. Run routes only file, start, cancel and read runs: a start request executes
 * the run synchronously and nothing anywhere else can trigger one.
 */
export async function evalApi(store: Store, user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
  const path = url.pathname;
  if (path !== '/api/eval' && !path.startsWith('/api/eval/')) return undefined;
  superAdmin(user);

  if (path === '/api/eval/sets') {
    if (method === 'GET') {
      const repositoryId = url.searchParams.get('repository_id') ?? undefined;
      const result = await listEvalSets(store, {
        repositoryId,
        offset: page(url.searchParams.get('offset'), 0, 1_000_000),
        limit: page(url.searchParams.get('limit'), 50, 100),
      });
      return result as unknown as Json;
    }
    if (method === 'POST') return await createEvalSet(store, input, user.id) as unknown as Json;
    return fail(405, 'method_not_allowed');
  }

  const tasks = setTasksRoute.exec(path);
  if (tasks) {
    if (method === 'GET') {
      return await listEvalTasks(store, tasks[1]!, {
        split: splitParam(url.searchParams.get('split')),
        status: statusParam(url.searchParams.get('status')),
        offset: page(url.searchParams.get('offset'), 0, 1_000_000),
        limit: page(url.searchParams.get('limit'), 50, 200),
      }) as unknown as Json;
    }
    if (method === 'POST') return await createEvalTask(store, tasks[1]!, input, user.id) as unknown as Json;
    return fail(405, 'method_not_allowed');
  }

  const set = setRoute.exec(path);
  if (set) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return await getEvalSet(store, set[1]!) as unknown as Json;
  }

  if (path === '/api/eval/tasks/import') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return await importEvalTaskFromHistory(store, input, user.id) as unknown as Json;
  }

  if (path === '/api/eval/outcome-mining/import') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return await mineOutcomeEvalTasks(store, input, user.id) as unknown as Json;
  }

  const retire = taskRetireRoute.exec(path);
  if (retire) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return { task: await retireEvalTask(store, retire[1]!, user.id) } as unknown as Json;
  }

  const task = taskRoute.exec(path);
  if (task) {
    if (method === 'GET') return await getEvalTask(store, task[1]!) as unknown as Json;
    if (method === 'PATCH') return await updateEvalTask(store, task[1]!, input as Record<string, unknown>, user.id) as unknown as Json;
    return fail(405, 'method_not_allowed');
  }

  if (path === '/api/eval/runs') {
    if (method === 'GET') {
      return await listEvalRuns(store, {
        repositoryId: url.searchParams.get('repository_id') ?? undefined,
        setId: url.searchParams.get('set_id') ?? undefined,
        offset: page(url.searchParams.get('offset'), 0, 1_000_000),
        limit: page(url.searchParams.get('limit'), 50, 100),
      }) as unknown as Json;
    }
    if (method === 'POST') return await createEvalRun(store, input, user.id) as unknown as Json;
    return fail(405, 'method_not_allowed');
  }

  const start = runStartRoute.exec(path);
  if (start) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return (await startEvalRun(store, start[1]!, user.id)) as unknown as Json;
  }

  const cancel = runCancelRoute.exec(path);
  if (cancel) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return await cancelEvalRun(store, cancel[1]!, user.id) as unknown as Json;
  }

  const report = runReportRoute.exec(path);
  if (report) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return await getEvalRunReport(store, report[1]!) as unknown as Json;
  }

  const run = runRoute.exec(path);
  if (run) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return await getEvalRun(store, run[1]!) as unknown as Json;
  }

  const result = runResultRoute.exec(path);
  if (result) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return await getEvalRunResult(store, result[1]!) as unknown as Json;
  }

  return fail(404, 'not_found');
}
