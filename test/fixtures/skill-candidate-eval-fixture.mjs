import { seed } from './store.mjs';
// Shared scenario for paired skill-variant evaluation tests: a store with one repository, a
// console-authored baseline skill, one visible project model on a loopback upstream (with
// pricing), the repository default policy, an eval API caller and both candidate-surface callers
// wired the same way src/server.ts dispatches them. The two experimental switches are opt-in per
// scenario so the fail-closed posture can be asserted against the exact default deployment.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from './database-fixture.mjs';
import { evalUpstream } from './eval-upstream-fixture.mjs';
import { evalApi } from '../../dist/eval/api.js';
import { skillCandidateEvalsApi } from '../../dist/roles/skill-candidate-evals.js';
import { skillCandidatesApi } from '../../dist/roles/skill-candidates.js';
import { createConsoleSkill } from '../../dist/roles/skill-library.js';
import { HttpError } from '../../dist/core/security.js';

export const superUser = { id: 'admin-1', username: 'admin', role: 'super_admin', csrf: 'csrf', repositories: ['101'] };
export const projectAdmin = { id: 'proj-1', username: 'pm', role: 'project_admin', csrf: 'csrf', repositories: ['101'] };
export const SLUG = 'deploy-ops';

export function skillMd(name = SLUG, description = 'Baseline runbook v1.') {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# Body\n`;
}

export function proposalFiles(description) {
  return [
    { path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd(SLUG, description) },
    { path: `.agents/skills/${SLUG}/references/runbook.md`, content: '# Runbook\n' },
  ];
}

export async function pairingFixture(t, { switches = 'both' } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'skill-candidate-evals-api-'));
  const store = await fixtureStore(join(directory, 'control.sqlite'), randomBytes(32));
  t.after(async () => { await store.closeAsync(); rmSync(directory, { recursive: true, force: true }); });
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES(?,?,?,'1','{}',?)", 'acct-1', 'acct', 'github_app', new Date().toISOString());
  await seed(store, 'INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', '101', 'acme/alpha', 'owner-1', 'acct-1');
  await seed(store, 'INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', '102', 'acme/beta', 'owner-1', 'acct-1');
  const upstream = await evalUpstream(t);
  await seed(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,?,?,?,?,?,?)',
    'model-1', '101', upstream.url, 'fixture-model', store.secrets.seal({ value: 'sk-fixture-secret' }, 'model:model-1'), 1, new Date().toISOString());
  await seed(store, 'INSERT INTO model_pricing(model_id,currency,input_per_million,output_per_million,cache_per_million) VALUES(?,?,?,?,?)',
    'model-1', 'USD', 3, 12, 1.5);
  // The repository's default model, so a pairing started without model_id resolves it.
  await seed(store, 'INSERT INTO policies(repository_id,model_id,review_enabled,development_enabled) VALUES(?,?,0,1)', '101', 'model-1');
  const created = await createConsoleSkill(store, '101', { slug: SLUG, files: [{ path: 'SKILL.md', content: skillMd(SLUG, 'Seeded v1.') }] }, 'seeder');
  if (switches === 'both' || switches === 'candidates' || switches === 'candidates-only') {
    await store.settings.set('eval.skill_candidates_ui', true, 'admin');
  }
  if (switches === 'both' || switches === 'pairing-only') {
    await store.settings.set('eval.skill_variants_pairing', true, 'admin');
  }
  const call = api => actor => async (method, path, input = {}) =>
    api(store, actor, method, new URL('http://control-plane.test' + path), input);
  return {
    store,
    upstream,
    repositoryId: '101',
    skillId: created.skill.id,
    superUser,
    projectAdmin,
    callApi: call(skillCandidateEvalsApi)(superUser),
    callAdminApi: call(skillCandidateEvalsApi)(projectAdmin),
    callCandidateApi: call(skillCandidatesApi)(superUser),
    callEvalApi: call(evalApi)(superUser),
  };
}

export async function httpError(fx, method, path, input = {}, caller) {
  const call = caller === projectAdmin ? fx.callAdminApi : fx.callApi;
  try {
    await call(method, path, input);
  } catch (error) {
    if (!(error instanceof HttpError)) throw new Error(`${method} ${path} threw ${error?.constructor?.name} instead of an HttpError: ${error?.message}`);
    return error;
  }
  throw new Error(`${method} ${path} was expected to be rejected but succeeded`);
}

export async function createDraftCandidate(fx, description = 'Proposed v2.') {
  return fx.callCandidateApi('POST', `/api/repositories/101/skills/${encodeURIComponent(fx.skillId)}/candidates`, { files: proposalFiles(description) });
}

const T1_PROMPT = 'Route the incident to the on-call owner';
const T2_PROMPT = 'Reproduce and fix the flaky release check';

const pairingTasks = {
  T1_PROMPT,
  T2_PROMPT,
  T1_EXPECTED: {
    verdict: 'complete',
    checks: [
      { id: 'ack', kind: 'contains', value: 'ACK', weight: 1 },
      { id: 'better', kind: 'contains', value: 'IMPROVED', weight: 3 },
    ],
  },
  T2_EXPECTED: {
    verdict: 'complete',
    checks: [{ id: 'ack', kind: 'contains', value: 'ACK', weight: 2 }],
  },
};

/** Seeds one eval set with two contracted tasks and one contract-less task on the fixture repository. */
export async function seedBank(fx) {
  const set = await fx.callEvalApi('POST', '/api/eval/sets', { repository_id: fx.repositoryId, name: 'Pairing bank' });
  const t1 = await fx.callEvalApi('POST', `/api/eval/sets/${set.id}/tasks`, {
    split: 'train', title: 'Route the incident', prompt: T1_PROMPT, expected: pairingTasks.T1_EXPECTED,
  });
  const t2 = await fx.callEvalApi('POST', `/api/eval/sets/${set.id}/tasks`, {
    split: 'validation', title: 'Fix the flaky check', prompt: T2_PROMPT, expected: pairingTasks.T2_EXPECTED,
  });
  const t3 = await fx.callEvalApi('POST', `/api/eval/sets/${set.id}/tasks`, {
    split: 'test', title: 'No contract here', prompt: 'Write the postmortem', expected: { verdict: 'complete' },
  });
  return { set, tasks: { t1, t2, t3 } };
}

/**
 * Routes the loopback upstream per arm: the baseline prompt carries the seeded SKILL.md, the
 * candidate prompt the proposed one. The baseline answers without the IMPROVED marker, the
 * candidate with it — a deterministic score gap the pairing must report, never merge.
 */
export function routeByArm(fx, texts = {}) {
  const baselineText = texts.baseline ?? 'ACK standard runbook';
  const candidateText = texts.candidate ?? 'ACK IMPROVED runbook';
  fx.upstream.state.handler = (record, res) => {
    const prompt = record.body?.messages?.[0]?.content ?? '';
    if (prompt.includes('Seeded v1.')) return fx.upstream.answer(res, 200, fx.upstream.bodyFor(record.url, baselineText, { input: 100, output: 20, cached: 10 }));
    if (prompt.includes('Proposed v2.')) return fx.upstream.answer(res, 200, fx.upstream.bodyFor(record.url, candidateText, { input: 120, output: 25, cached: 10 }));
    fx.upstream.answer(res, 500, { error: { message: 'unrouted prompt' } });
  };
}

export const near = (value, expected, epsilon = 1e-12) => Math.abs(value - expected) < epsilon;
