// Shared scenario for evaluation-run tests: a store with one repository, one visible project model
// on a loopback upstream (with pricing), the repository default policy, and an eval API caller
// wired the same way src/server.ts dispatches it. Registration order matters on Windows: the store
// must close before its directory is removed.
import { EventEmitter, once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from './database-fixture.mjs';
import { seed } from './store.mjs';
import { evalUpstream } from './eval-upstream-fixture.mjs';
import { evalApi } from '../../dist/eval/api.js';
import { HttpError } from '../../dist/core/security.js';

const superAdmin = { id: 'admin', role: 'super_admin', repositories: [] };
const projectAdmin = { id: 'pm-1', role: 'project_admin', repositories: ['repo-1'] };

export async function evalRunFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-run-'));
  const databasePath = join(directory, 'control.sqlite');
  const key = randomBytes(32);
  const store = await fixtureStore(databasePath, key);
  t.after(async () => { await store.closeAsync(); rmSync(directory, { recursive: true, force: true }); });
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES(?,?,?,'1','{}',?)", 'acct-1', 'acct', 'github_app', new Date().toISOString());
  await seed(store, 'INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', 'repo-1', 'owner/repo-1', 'owner-1', 'acct-1');
  const upstream = await evalUpstream(t);
  await seed(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,?,?,?,?,?,?)',
    'model-1', 'repo-1', upstream.url, 'fixture-model', store.secrets.seal({ value: 'sk-fixture-secret' }, 'model:model-1'), 1, new Date().toISOString());
  await seed(store, 'INSERT INTO model_pricing(model_id,currency,input_per_million,output_per_million,cache_per_million) VALUES(?,?,?,?,?)',
    'model-1', 'USD', 3, 12, 1.5);
  // The repository's default model, so a run created without model_id resolves it.
  await seed(store, 'INSERT INTO policies(repository_id,model_id,review_enabled,development_enabled) VALUES(?,?,0,1)', 'repo-1', 'model-1');
  const call = (actor) => async (method, path, input = {}) =>
    evalApi(store, actor, method, new URL('http://control-plane.test' + path), input);
  return {
    store,
    upstream,
    repositoryId: 'repo-1',
    superAdmin,
    databasePath,
    key,
    callApi: call(superAdmin),
    callAdminApi: call(projectAdmin),
  };
}

// The unscored task would immediately persist a skipped result (one per arm).
// Break created_at ties before the roster is built, then hold the first real fetch
// open until the caller cancels it. A running row alone does not prove dispatch.
export async function holdFirstCompletion(fx, scoredTask, timeoutMs) {
  await fx.store.pg.sql`UPDATE eval_tasks SET created_at='2000-01-01T00:00:00.000Z' WHERE id=${scoredTask.id}`;
  const upstream = new EventEmitter();
  fx.upstream.state.handler = () => { upstream.emit('request'); };
  return { started: once(upstream, 'request', { signal: AbortSignal.timeout(timeoutMs) }) };
}

export async function httpError(fx, method, path, input = {}) {
  try {
    await fx.callApi(method, path, input);
  } catch (error) {
    if (!(error instanceof HttpError)) throw new Error(`${method} ${path} threw ${error?.constructor?.name} instead of an HttpError: ${error?.message}`);
    return error;
  }
  throw new Error(`${method} ${path} was expected to be rejected but succeeded`);
}

/** Sleep helper for polling a run's status while its start call is in flight. */
export const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export async function waitForStatus(fx, runId, status, attempts = 200) {
  for (let i = 0; i < attempts; i++) {
    const run = await fx.callApi('GET', `/api/eval/runs/${runId}`);
    if (run.status === status) return run;
    await pause(10);
  }
  throw new Error(`run ${runId} did not reach status ${status} within ${attempts} polls`);
}
