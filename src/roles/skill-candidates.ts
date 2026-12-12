import { createHash } from 'node:crypto';
import type { Queryable, TransactionSql } from '../db/database.js';
import { oldShape } from '../db/old-sql.js';
import type { Row, Store } from '../storage/database.js';
import { fail, HttpError, randomId, type Json } from '../core/security.js';
import { configuredRedactor } from '../core/redaction.js';
import { evalSkillCandidatesUiEnabled } from '../app/settings.js';
import { superAdmin, repository, type Actor } from '../app/auth.js';
import {
  getSkill,
  validateSkillFiles,
  SKILL_ID_PATTERN,
  SKILL_SLUG_PATTERN,
  assertSafeSkillFilePath,
  type SkillOrigin,
  type SkillVersionFile,
  type SkillVersionFileSummary,
} from './skill-library.js';

// Experimental skill candidates (RSI evolution step 3, docs/design/evaluation-and-rsi.md): a
// proposal to add one new version on top of an existing skill library entry. This knife ships the
// entity, the three-level scope enforcement and the fail-closed API. Pairing is separately gated
// in skill-candidate-evals.ts. Promotion has no trigger path here.
//
// Red lines pinned by tests (test/ut/src/roles/skill-candidates.test.mjs,
// test/st/src/roles/skill-candidates-api.test.mjs):
//  - the whole surface sits behind `eval.skill_candidates_ui`, default off, and every endpoint
//    answers 409 `skill_candidates_disabled` while the switch is off;
//  - the three-level scope is enforced bidirectionally by the control plane as pure functions:
//    `Editable` is exactly `.agents/skills/<slug>/**`, sibling skill directories are `readonly`
//    and everything else (platform source, eval assets, `.github/`, ...) is `no_access`;
//  - `no_access` rejection is hardcoded — there is no setting, environment variable or request
//    field that can widen the boundary;
//  - the same pure validators run again at any future materialization: stored proposals are never
//    trusted as declarations of what was checked.

export const SKILL_CANDIDATES_ROOT = '.agents/skills';

export const SKILL_CANDIDATE_SCOPES = ['editable', 'readonly', 'no_access'] as const;
export type SkillCandidateScope = typeof SKILL_CANDIDATE_SCOPES[number];

export const SKILL_CANDIDATE_STATUSES = ['draft', 'evaluating', 'promoted', 'rejected'] as const;
export type SkillCandidateStatus = typeof SKILL_CANDIDATE_STATUSES[number];

// Status transitions this pipeline can produce: `created` (draft), `withdrawn` (draft -> rejected),
// `eval_started` (draft -> evaluating, the paired-variant evaluation) and, since the promotion
// stage, `promoted` / `rejected` out of `evaluating` — the two resolutions the promotion gate
// drives (src/roles/skill-promotion.ts). Everything else stays forbidden: no API path, no setting
// and no request field can produce it.
const TERMINAL_TRANSITIONS = new Set<string>(['draft:rejected', 'draft:evaluating', 'evaluating:promoted', 'evaluating:rejected']);

export const SKILL_CANDIDATE_REASON_MAX = 1000;

export interface SkillCandidateSummary {
  id: string;
  repository_id: string;
  skill_id: string;
  slug: string;
  skill_origin: SkillOrigin;
  base_version_id: string;
  base_version: number;
  name: string;
  description: string;
  status: SkillCandidateStatus;
  rejection_reason: string | null;
  file_count: number;
  total_bytes: number;
  content_hash: string;
  created_at: string;
  created_by: string;
  updated_at: string;
  updated_by: string | null;
}

export interface SkillCandidateDetail extends SkillCandidateSummary {
  files: SkillVersionFileSummary[] | SkillVersionFile[];
}

export interface SkillCandidateEvent {
  id: string;
  candidate_id: string;
  event: string;
  from_status: SkillCandidateStatus | null;
  to_status: SkillCandidateStatus;
  detail: Json;
  actor: string;
  created_at: string;
}

const nowIso = () => new Date().toISOString();
const sha256Text = (value: string) => createHash('sha256').update(value).digest('hex');

function parseJsonColumn(value: unknown): Json {
  if (typeof value !== 'string' || !value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Json : {};
  } catch {
    return {};
  }
}

function parseStoredFiles(raw: unknown): SkillVersionFile[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item: any) => ({
      path: String(item.path),
      sha256: String(item.sha256),
      bytes: Number(item.bytes),
      encoding: item.encoding === 'base64' ? 'base64' : 'utf8',
      content: String(item.content ?? ''),
      ...(item.executable ? { executable: true } : {}),
    }));
  } catch {
    return [];
  }
}

function stripFileContent(files: SkillVersionFile[]): SkillVersionFileSummary[] {
  return files.map(({ content: _content, ...rest }) => rest);
}

/**
 * Classifies one repository-relative path against a candidate's skill slug. Pure and hardcoded:
 * there is deliberately no option, setting or environment input to widen the result.
 *
 *  - `editable`  — exactly `.agents/skills/<slug>/**`: the only class a proposal may write;
 *  - `readonly`  — sibling skill directories `.agents/skills/<other>/**` (readable context for
 *    later evaluation knives, never writable);
 *  - `no_access` — everything else: platform source, eval assets, `.github/`, hidden paths and
 *    every location outside the skill root.
 */
export function classifySkillCandidatePath(slug: string, repoPath: string): SkillCandidateScope {
  const prefix = `${SKILL_CANDIDATES_ROOT}/`;
  if (!repoPath.startsWith(prefix)) return 'no_access';
  const segments = repoPath.slice(prefix.length).split('/');
  // Fail closed on traversal and empty segments: a path containing `.` / `..` / `` parts is never
  // editable, no matter how plausible its prefix looks. Shape-level rejection happens separately.
  if (segments.some(part => !part || part === '.' || part === '..')) return 'no_access';
  const base = segments[0]!;
  if (base === slug) return segments.length > 1 ? 'editable' : 'no_access';
  if (SKILL_SLUG_PATTERN.test(base)) return 'readonly';
  return 'no_access';
}

/** Maps a scoped proposal file back to its skill-root-relative path (`.agents/skills/<slug>/` stripped). */
export function skillCandidateRelativePath(slug: string, repoPath: string): string {
  const prefix = `${SKILL_CANDIDATES_ROOT}/${slug}/`;
  return repoPath.slice(prefix.length);
}

export interface SkillCandidateProposal {
  /** Validated proposal files with repository-relative paths (exactly as scoped and stored). */
  files: SkillVersionFile[];
  name: string;
  description: string;
  file_count: number;
  total_bytes: number;
  content_hash: string;
}

/**
 * Pure fail-closed gate for one skill candidate proposal. Every input file must carry a safe
 * repository-relative path classified `editable` for `slug`; otherwise 400
 * `skill_candidate_invalid_scope`. The surviving files are then re-anchored to the skill root and
 * validated against the full skill library contract (SKILL.md frontmatter, file count, byte caps,
 * controlled assets) — the same validators that govern library versions, so a candidate can never
 * widen tools or permissions beyond what any other skill version may carry.
 *
 * Reused verbatim at future materialization time: the stored proposal is re-validated end to end
 * instead of trusting what was declared at generation time.
 */
export function validateSkillCandidateProposal(
  slug: string,
  rawFiles: unknown,
  options: { redact?: (text: string) => string; field?: string } = {},
): SkillCandidateProposal {
  const field = options.field ?? 'files';
  if (!SKILL_SLUG_PATTERN.test(slug)) fail(400, 'invalid_skill_slug', 'slug');
  if (!Array.isArray(rawFiles) || !rawFiles.length) {
    fail(400, 'invalid_skill_files', field);
  }
  const proposed = rawFiles as unknown[];
  const prefix = `${SKILL_CANDIDATES_ROOT}/${slug}/`;
  // Field-level validation (content, encoding, executable) is delegated to validateSkillFiles below;
  // this loop only pins the repository-relative scope boundary and re-anchors the paths.
  const skillRelative: unknown[] = [];
  for (let i = 0; i < proposed.length; i++) {
    const itemField = `${field}[${i}]`;
    const rawItem = proposed[i];
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) fail(400, 'invalid_skill_file', itemField);
    const item = rawItem as Record<string, unknown>;
    const repoPath = assertSafeSkillFilePath(item.path, `${itemField}.path`);
    const scope = classifySkillCandidatePath(slug, repoPath);
    if (scope !== 'editable') {
      fail(400, 'skill_candidate_invalid_scope', `${itemField}.path`, { path: repoPath, scope });
    }
    const relative = skillCandidateRelativePath(slug, repoPath);
    assertSafeSkillFilePath(relative, `${itemField}.path`);
    // All raw fields ride along (path rewritten): validateSkillFiles rejects unknown keys itself,
    // so a typo like `path2` cannot slip through silently.
    skillRelative.push({ ...item, path: relative });
  }
  const validated = validateSkillFiles(skillRelative, { redact: options.redact, field });
  const files: SkillVersionFile[] = validated.files.map(file => ({ ...file, path: prefix + file.path }));
  return {
    files,
    name: validated.name,
    description: validated.description,
    file_count: validated.file_count,
    total_bytes: validated.total_bytes,
    // Hash of the repository-relative descriptor set: the identity of this proposal as scoped.
    content_hash: sha256Text(JSON.stringify(files.map(file => ({
      path: file.path, sha256: file.sha256, bytes: file.bytes, encoding: file.encoding, executable: Boolean(file.executable),
    })))),
  };
}

function toCandidate(row: Row, options: { includeContent?: boolean } = {}): SkillCandidateDetail {
  const files = parseStoredFiles(row.files);
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    skill_id: String(row.skill_id),
    slug: String(row.slug),
    skill_origin: String(row.skill_origin) as SkillOrigin,
    base_version_id: String(row.base_version_id),
    base_version: Number(row.base_version),
    name: String(row.name),
    description: String(row.description ?? ''),
    status: String(row.status) as SkillCandidateStatus,
    rejection_reason: row.rejection_reason == null ? null : String(row.rejection_reason),
    file_count: Number(row.file_count),
    total_bytes: Number(row.total_bytes),
    content_hash: String(row.content_hash),
    files: options.includeContent === false ? stripFileContent(files) : files,
    created_at: String(row.created_at),
    created_by: String(row.created_by),
    updated_at: String(row.updated_at),
    updated_by: row.updated_by == null ? null : String(row.updated_by),
  };
}

async function recordEvent(
  sql: TransactionSql,
  candidateId: string,
  event: string,
  fromStatus: SkillCandidateStatus | null,
  toStatus: SkillCandidateStatus,
  detail: Json,
  actor: string,
): Promise<void> {
  if (fromStatus && !TERMINAL_TRANSITIONS.has(`${fromStatus}:${toStatus}`))
    fail(409, 'skill_candidate_transition_forbidden', 'status');
  await sql`INSERT INTO skill_candidate_events (id,candidate_id,event,from_status,to_status,detail,actor,created_at)
    VALUES (${randomId()},${candidateId},${event},${fromStatus},${toStatus},${JSON.stringify(detail)},${actor},${nowIso()})`;
}

export async function recordSkillCandidateEvent(
  store: Store, candidateId: string, event: string, toStatus: SkillCandidateStatus, detail: Json, actor: string,
): Promise<void> {
  await store.pg.transaction(sql => recordEvent(sql, candidateId, event, null, toStatus, detail, actor));
}

/**
 * Records one real transition event (from_status set, so the state-machine rule applies): the
 * promotion gate writes `promoted` / `rejected` out of `evaluating` this way. The caller owns the
 * status UPDATE — this only appends the guarded event row.
 */
export async function recordSkillCandidateTransition(
  store: Store,
  candidateId: string,
  event: string,
  fromStatus: SkillCandidateStatus,
  toStatus: SkillCandidateStatus,
  detail: Json,
  actor: string,
): Promise<void> {
  await store.pg.transaction(sql => recordEvent(sql, candidateId, event, fromStatus, toStatus, detail, actor));
}


export async function beginSkillCandidateEvaluation(
  store: Store, repositoryId: string, skillId: string, candidateId: string, detail: Json, actor: string,
): Promise<SkillCandidateDetail> {
  return store.pg.transaction(async sql => {
    // Pin the same row that version changes and deletion lock before checking the freeze.
    const [skill] = await sql`SELECT latest_version FROM skills WHERE id=${skillId} FOR UPDATE`;
    const row = await candidateRow(sql, repositoryId, skillId, candidateId, true);
    if (row.status !== 'draft') fail(409, 'skill_candidate_not_draft', 'status');
    if (Number(skill?.latest_version) !== Number(row.base_version))
      fail(409, 'skill_candidate_base_stale', 'base_version', { base_version: row.base_version, latest_version: skill?.latest_version });
    const [updated] = await sql`UPDATE skill_candidates SET status='evaluating', updated_at=${nowIso()}, updated_by=${actor}
      WHERE id=${candidateId} RETURNING *`;
    await recordEvent(sql, candidateId, 'eval_started', 'draft', 'evaluating', detail, actor);
    store.audit(actor, 'skill_candidate.evaluation_started', candidateId, repositoryId);
    return toCandidate({ ...oldShape([updated!])[0], skill_origin: row.skill_origin });
  });
}

async function candidateRow(sql: Queryable, repositoryId: string, skillId: string, candidateId: string, lock = false): Promise<Row> {
  if (typeof candidateId !== 'string' || !candidateId) fail(400, 'invalid_skill_candidate_id', 'candidate_id');
  const rows = await sql`SELECT c.*, s.origin AS skill_origin FROM skill_candidates c JOIN skills s ON s.id = c.skill_id
    WHERE c.id=${candidateId} AND c.repository_id=${repositoryId} AND c.skill_id=${skillId}
    ${lock ? sql`FOR UPDATE OF c` : sql``}`;
  const [row] = oldShape(rows);
  if (!row) fail(404, 'skill_candidate_not_found', 'candidate_id');
  return row!;
}

/**
 * Creates one draft candidate: a proposal to add one new version on top of `skillId`'s current
 * `latest_version` (snapshotted as `base_version_id`). The proposal must stay inside the skill's
 * own `.agents/skills/<slug>/` directory; out-of-scope attempts are rejected and audited.
 */
export async function createSkillCandidate(
  store: Store,
  repositoryId: string,
  skillId: string,
  input: { files?: unknown },
  actor: string,
): Promise<SkillCandidateDetail> {
  if (typeof skillId !== 'string' || !SKILL_ID_PATTERN.test(skillId)) fail(400, 'invalid_skill_id', 'skill_id');
  // The target must be a library entry visible from this project (builtin or the project's own).
  const { skill } = await getSkill(store, repositoryId, skillId, { include_content: false });
  const slug = skill.slug;
  let proposal: SkillCandidateProposal;
  try {
    proposal = validateSkillCandidateProposal(slug, input?.files, { redact: value => configuredRedactor(store).text(value) });
  } catch (error) {
    if (error instanceof HttpError && error.code === 'skill_candidate_invalid_scope') {
      store.audit(actor, 'skill_candidate.scope_rejected', skillId, repositoryId);
    }
    throw error;
  }
  const id = randomId();
  const now = nowIso();
  const baseVersion = skill.latest_version;
  return store.pg.transaction(async sql => {
    await sql`INSERT INTO skill_candidates
      (id,repository_id,skill_id,slug,base_version_id,base_version,name,description,files,file_count,total_bytes,content_hash,created_at,created_by,updated_at,updated_by)
      VALUES (${id},${repositoryId},${skillId},${slug},${skillId + '@' + baseVersion},
        ${baseVersion},${proposal.name},${proposal.description},${JSON.stringify(proposal.files)},${proposal.file_count},
        ${proposal.total_bytes},${proposal.content_hash},${now},${actor},${now},${actor})`;
    await recordEvent(sql, id, 'created', null, 'draft', { skill_id: skillId, base_version: baseVersion }, actor);
    store.audit(actor, 'skill_candidate.created', id, repositoryId);
    return toCandidate(await candidateRow(sql, repositoryId, skillId, id));
  });
}

/** Lists one skill's candidates, newest first, optionally filtered by status. */
export async function listSkillCandidates(
  store: Store,
  repositoryId: string,
  skillId: string,
  options: { status?: unknown; offset?: number; limit?: number } = {},
): Promise<{ skill_id: string; candidates: SkillCandidateSummary[]; total: number; next_offset: number | null }> {
  return store.pg.transaction(async sql => {
    // A skill of another project answers 404 instead of an empty list.
    await getSkill(store, repositoryId, skillId, { include_content: false });
    const { status } = options;
    const filtered = status !== undefined && status !== null && status !== '';
    if (filtered && (typeof status !== 'string' || !(SKILL_CANDIDATE_STATUSES as readonly string[]).includes(status)))
      fail(400, 'invalid_skill_candidate_status', 'status');

    const where = sql`c.repository_id=${repositoryId} AND c.skill_id=${skillId}
      ${filtered ? sql`AND c.status=${status as string}` : sql``}`;
    const offset = Math.max(0, options.offset ?? 0);
    const limit = Math.min(100, Math.max(1, options.limit ?? 50));
    const [count] = await sql`SELECT count(*) AS n FROM skill_candidates c WHERE ${where}`;
    const total = Number(count?.n ?? 0);
    const rows = await sql`SELECT c.*, s.origin AS skill_origin FROM skill_candidates c JOIN skills s ON s.id = c.skill_id
      WHERE ${where} ORDER BY c.created_at DESC, c.id DESC LIMIT ${limit} OFFSET ${offset}`;
    const candidates = oldShape(rows).map(row => toCandidate(row, { includeContent: false }));
    return { skill_id: skillId, candidates, total, next_offset: offset + candidates.length < total ? offset + candidates.length : null };
  }, { isolation: 'repeatable read', readOnly: true });
}

/** Reads one candidate, optionally omitting its file contents. */
export async function getSkillCandidate(
  store: Store,
  repositoryId: string,
  skillId: string,
  candidateId: string,
  options: { includeContent?: boolean } = {},
): Promise<SkillCandidateDetail> {
  return toCandidate(await candidateRow(store.pg.sql, repositoryId, skillId, candidateId), options);
}

/** Events of one candidate, oldest first: the per-candidate audit trail of every transition. */
export async function listSkillCandidateEvents(store: Store, repositoryId: string, skillId: string, candidateId: string): Promise<SkillCandidateEvent[]> {
  return store.pg.transaction(async sql => {
    await candidateRow(sql, repositoryId, skillId, candidateId);
    // `created_at` has millisecond precision: tie-break on insertion-ordered `seq`, not random hex `id`.
    const rows = await sql`SELECT * FROM skill_candidate_events WHERE candidate_id=${candidateId} ORDER BY created_at, seq`;
    return oldShape(rows).map(row => ({
      id: String(row.id),
      candidate_id: String(row.candidate_id),
      event: String(row.event),
      from_status: row.from_status == null ? null : String(row.from_status) as SkillCandidateStatus,
      to_status: String(row.to_status) as SkillCandidateStatus,
      detail: parseJsonColumn(row.detail),
      actor: String(row.actor),
      created_at: String(row.created_at),
    }));
  }, { isolation: 'repeatable read', readOnly: true });
}

/**
 * Withdraws a draft candidate with a reason: the only transition this knife exposes
 * (`draft -> rejected`). `evaluating` and `promoted` are reserved status bits without any API path.
 */
export async function withdrawSkillCandidate(
  store: Store,
  repositoryId: string,
  skillId: string,
  candidateId: string,
  input: { reason?: unknown },
  actor: string,
): Promise<SkillCandidateDetail> {
  const reason = input?.reason;
  if (typeof reason !== 'string' || !reason.trim() || reason.length > SKILL_CANDIDATE_REASON_MAX || reason.includes('\0')) {
    fail(400, 'invalid_skill_candidate_reason', 'reason');
  }
  const withdrawalReason = (reason as string).trim();
  return store.pg.transaction(async sql => {
    const row = await candidateRow(sql, repositoryId, skillId, candidateId, true);
    if (row.status !== 'draft') fail(409, 'skill_candidate_not_draft', 'status');
    const [updated] = await sql`UPDATE skill_candidates
      SET status='rejected', rejection_reason=${withdrawalReason}, updated_at=${nowIso()}, updated_by=${actor}
      WHERE id=${candidateId} RETURNING *`;
    await recordEvent(sql, candidateId, 'withdrawn', 'draft', 'rejected', { reason: withdrawalReason }, actor);
    store.audit(actor, 'skill_candidate.withdrawn', candidateId, repositoryId);
    return toCandidate({ ...oldShape([updated!])[0], skill_origin: row.skill_origin });
  });
}

const candidateRoute = /^\/api\/repositories\/([^/]+)\/skills\/([^/]+)\/candidates(?:\/([^/]+)(?:\/([^/]+))?)?$/;

function candidatePage(url: URL) {
  const page = (raw: string | null, fallback: number, max: number): number => {
    if (raw === null || raw === '') return fallback;
    if (!/^\d+$/.test(raw)) fail(400, 'invalid_pagination');
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value > max) fail(400, 'invalid_pagination');
    return value;
  };
  return { offset: page(url.searchParams.get('offset'), 0, 1_000_000), limit: page(url.searchParams.get('limit'), 50, 100) };
}

/**
 * Super-admin REST surface for skill candidates, mounted in the skill library namespace:
 *
 *  - `POST   /api/repositories/:id/skills/:skillId/candidates`            create draft proposal
 *  - `GET    /api/repositories/:id/skills/:skillId/candidates?status=`    list with status filter
 *  - `GET    /api/repositories/:id/skills/:skillId/candidates/:candidate` detail (with contents)
 *  - `GET    /api/repositories/:id/skills/:skillId/candidates/:candidate/events` audit trail
 *  - `POST   /api/repositories/:id/skills/:skillId/candidates/:candidate/withdraw`  draft -> rejected
 *
 * Every route is gated twice: `super_admin` first (non-admins get 403 and learn nothing about the
 * feature), then the `eval.skill_candidates_ui` switch — while it is off every endpoint fails
 * closed with 409 `skill_candidates_disabled`, so an upgraded deployment behaves exactly as before.
 */
export async function skillCandidatesApi(store: Store, user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
  const match = candidateRoute.exec(url.pathname);
  if (!match) return undefined;
  superAdmin(user);
  if (!evalSkillCandidatesUiEnabled(store)) fail(409, 'skill_candidates_disabled');
  const repo = match[1]!;
  repository(store, user, repo);
  let skillId: string;
  try {
    skillId = decodeURIComponent(match[2]!);
  } catch {
    return fail(400, 'invalid_skill_id', 'skill_id');
  }
  const candidateId = match[3];
  const action = match[4];

  if (!candidateId) {
    if (method === 'GET') {
      const { offset, limit } = candidatePage(url);
      return await listSkillCandidates(store, repo, skillId, { status: url.searchParams.get('status') ?? undefined, offset, limit }) as unknown as Json;
    }
    if (method === 'POST') {
      if (Object.keys(input).some(key => key !== 'files')) fail(400, 'unknown_field');
      return await createSkillCandidate(store, repo, skillId, { files: input.files }, user.id) as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  if (action === 'withdraw') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    if (Object.keys(input).some(key => key !== 'reason')) fail(400, 'unknown_field');
    return await withdrawSkillCandidate(store, repo, skillId, candidateId, { reason: input.reason }, user.id) as unknown as Json;
  }
  if (action === 'events') {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return { candidate_id: candidateId, events: await listSkillCandidateEvents(store, repo, skillId, candidateId) } as unknown as Json;
  }
  if (action) return fail(404, 'not_found');
  if (method === 'GET') return await getSkillCandidate(store, repo, skillId, candidateId) as unknown as Json;
  return fail(405, 'method_not_allowed');
}
