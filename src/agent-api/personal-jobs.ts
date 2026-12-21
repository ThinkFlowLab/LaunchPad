import type { Actor } from '../app/auth.js';
import type { Row, Store } from '../storage/database.js';
import type { TransactionSql } from '../db/database.js';
import { authorize, type ActorContext } from '../identity/authorization.js';
import { fail, fields, randomId, text, type Json } from '../core/security.js';
import { configuredRedactor, publicText } from '../core/redaction.js';
import type { AuthenticatedAgentToken } from './tokens.js';

type Owner = { actor: ActorContext; userId: string; project: string };
const limit = 20;
const binding = (id: string) => 'personal-agent-job:' + id;

function permit(owner: Owner) {
  authorize(owner.actor, 'tasks.read', { project_id: owner.project });
  authorize(owner.actor, 'tasks.write', { project_id: owner.project });
}

// Keep the assignment stable through the write. A queued agent request must not
// resurrect work after revocation, even before the revocation notification arrives.
async function lockToken(sql: TransactionSql, owner: Owner, tokenId: string) {
  const [token] = await sql`SELECT scopes, project_ids, expires_at FROM agent_api_tokens
    WHERE id=${tokenId} AND principal_id=${owner.actor.principal_id} AND user_id=${owner.userId}
    AND revoked_at IS NULL FOR SHARE`;
  if (!token || Number(token.expires_at) <= Date.now() ||
      !JSON.parse(token.scopes).includes('tasks') ||
      (token.project_ids && !JSON.parse(token.project_ids).includes(owner.project))) {
    return fail(403, 'personal_job_token_unavailable');
  }
}

function view(store: Store, row: Row): Json {
  return {
    id: row.id, project: row.repository_id, full_name: store.directory.project(row.repository_id)?.full_name,
    state: row.state, revision: row.revision,
    created_at: row.created_at, updated_at: row.updated_at,
    ...store.secrets.open(row.payload, binding(row.id)),
  };
}

function safeText(store: Store, project: string, value: unknown, max: number) {
  const input = text(value, max);
  const redactor = configuredRedactor(store, project);
  if (publicText(redactor.text(input), redactor) !== input) return fail(400, 'personal_job_contains_secret');
  return input;
}

function reference(value: unknown) {
  if (value === undefined) return null;
  if (!Number.isSafeInteger(value) || Number(value) < 1) return fail(400, 'invalid_field');
  return Number(value);
}

async function listJobs(store: Store, owner: Owner, tokenId?: string) {
  permit(owner);
  const rows = await store.pg.sql`SELECT * FROM personal_agent_jobs
    WHERE principal_id=${owner.actor.principal_id} AND repository_id=${owner.project}
      AND (${tokenId ?? null}::text IS NULL OR token_id=${tokenId ?? null})
    ORDER BY (state IN ('queued','running')) DESC, updated_at DESC, id LIMIT ${limit}`;
  permit(owner);
  return { jobs: rows.map(row => ({ ...view(store, row), ...(tokenId ? {} : { token_id: row.token_id }) })) };
}

async function assign(store: Store, owner: Owner, input: Json) {
  permit(owner);
  fields(input, ['project', 'token_id', 'request', 'issue_number']);
  const tokenId = text(input.token_id);
  const id = randomId();
  const payload = store.secrets.seal({
    request: safeText(store, owner.project, input.request, 4000),
    issue_number: reference(input.issue_number),
  }, binding(id));
  return store.pg.transaction(async sql => {
    // Serialize the per-owner active count across all of this person's tokens.
    await sql`SELECT id FROM users WHERE id=${owner.userId} FOR NO KEY UPDATE`;
    await lockToken(sql, owner, tokenId);
    const [active] = await sql`SELECT count(*)::int AS n FROM personal_agent_jobs
      WHERE principal_id=${owner.actor.principal_id} AND repository_id=${owner.project} AND state IN ('queued','running')`;
    if (active!.n >= limit) return fail(409, 'personal_job_limit');
    permit(owner);
    const [row] = await sql`INSERT INTO personal_agent_jobs
      (id,repository_id,principal_id,token_id,state,payload)
      VALUES (${id},${owner.project},${owner.actor.principal_id},${tokenId},'queued',${payload}) RETURNING *`;
    store.audit(owner.userId, 'personal_job.assigned', id, owner.project);
    return { job: view(store, row!) };
  });
}

// Only the console can assign/cancel. Only the exact assigned token can take
// ownership and publish progress. No project task, GitHub write or chat fan-out.
async function transition(store: Store, owner: Owner, args: Json, tokenId?: string) {
  permit(owner);
  const action = tokenId ? args.action : 'cancel';
  const starting = action === 'claim';
  const next = action === 'cancel' ? 'cancelled' : action === 'complete' ? 'completed'
    : action === 'fail' ? 'failed' : starting || action === 'progress' ? 'running'
    : fail(400, 'invalid_personal_job_action');
  const id = text(args.job_id);
  return store.pg.transaction(async sql => {
    if (tokenId) await lockToken(sql, owner, tokenId);
    const [current] = await sql`SELECT * FROM personal_agent_jobs WHERE id=${id}
      AND principal_id=${owner.actor.principal_id} AND repository_id=${owner.project}
      AND (${tokenId ?? null}::text IS NULL OR token_id=${tokenId ?? null}) FOR UPDATE`;
    if (!current) return fail(404, 'personal_job_not_found');
    if (current.revision !== args.expected_revision) return fail(409, 'personal_job_revision_conflict');
    const allowed = action === 'cancel' ? ['queued', 'running'] : [starting ? 'queued' : 'running'];
    if (!allowed.includes(current.state)) return fail(409, 'personal_job_not_active');
    const payload = store.secrets.open(current.payload, binding(id));
    if (action === 'cancel' || starting) {
      if (args.summary !== undefined || args.pr_number !== undefined) return fail(400, 'invalid_field');
    } else {
      payload.summary = safeText(store, owner.project, args.summary, 2000);
      if (args.pr_number !== undefined && action !== 'complete') return fail(400, 'invalid_field');
      if (action === 'complete') payload.pr_number = reference(args.pr_number);
    }
    permit(owner);
    const [row] = await sql`UPDATE personal_agent_jobs SET state=${next}, revision=revision+1,
      payload=${store.secrets.seal(payload, binding(id))}, updated_at=clock_timestamp() WHERE id=${id} RETURNING *`;
    store.audit(owner.userId, 'personal_job.' + action, id, owner.project);
    return { job: view(store, row!) };
  });
}

export async function personalJobTool(store: Store, auth: AuthenticatedAgentToken, project: string, tool: string, args: Json) {
  const owner = { actor: auth.actor, userId: auth.user.id, project };
  return tool === 'personal_jobs_list' ? listJobs(store, owner, auth.token.id) : transition(store, owner, args, auth.token.id);
}

export async function personalJobsConsole(store: Store, user: Actor, method: string, url: URL, body: Json) {
  if (user.context?.channel !== 'web') return fail(403, 'web_session_required');
  const project = text(method === 'GET' ? url.searchParams.get('project') : body.project);
  const owner = { actor: user.context, userId: user.id, project };
  const headers = { 'Cache-Control': 'no-store' };
  if (method === 'GET') return { status: 200, headers, body: await listJobs(store, owner) };
  if (method !== 'POST') return fail(405, 'method_not_allowed');
  if (body.action === 'cancel') {
    fields(body, ['action','project','job_id','expected_revision']);
    return { status: 200, headers, body: await transition(store, owner, body) };
  }
  return { status: 201, headers, body: await assign(store, owner, body) };
}
