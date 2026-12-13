import { createHash } from 'node:crypto';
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
// proposal to add one new version on top of an existing skill library entry. This stage ships the
// entity, the three-level scope enforcement and the fail-closed API; evaluation hooks and the
// promotion gate are later stages and have no trigger path here.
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

/** Ensures the `skill_candidates` and `skill_candidate_events` tables exist (idempotent startup migration). */
export function skillCandidatesStorage(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS skill_candidates (
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL,
      skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
      slug TEXT NOT NULL,
      base_version_id TEXT NOT NULL,
      base_version INTEGER NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      files TEXT NOT NULL,
      file_count INTEGER NOT NULL,
      total_bytes INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','evaluating','promoted','rejected')),
      rejection_reason TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT,
      CHECK(base_version >= 1)
    );
    CREATE INDEX IF NOT EXISTS skill_candidates_skill ON skill_candidates(skill_id, status);
    CREATE INDEX IF NOT EXISTS skill_candidates_repository ON skill_candidates(repository_id, status);
    CREATE TABLE IF NOT EXISTS skill_candidate_events (
      id TEXT PRIMARY KEY,
      candidate_id TEXT NOT NULL REFERENCES skill_candidates(id) ON DELETE CASCADE,
      event TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '{}',
      actor TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS skill_candidate_events_candidate ON skill_candidate_events(candidate_id);
  `);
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

function recordEvent(
  store: Store,
  candidateId: string,
  event: string,
  fromStatus: SkillCandidateStatus | null,
  toStatus: SkillCandidateStatus,
  detail: Json,
  actor: string,
): void {
  const key = fromStatus ? `${fromStatus}:${toStatus}` : toStatus;
  if (fromStatus && !TERMINAL_TRANSITIONS.has(key)) fail(409, 'skill_candidate_transition_forbidden', 'status');
  store.run(
    `INSERT INTO skill_candidate_events(id,candidate_id,event,from_status,to_status,detail,actor,created_at)
     VALUES(?,?,?,?,?,?,?,?)`,
    randomId(), candidateId, event, fromStatus, toStatus, JSON.stringify(detail), actor, nowIso(),
  );
}

/**
 * Appends a non-transition audit event to a candidate's trail (from_status stays null, so no
 * state-machine rule applies): the paired-evaluation run records `eval_completed` summaries this
 * way — the results are written back onto the candidate entity itself.
 */
export function recordSkillCandidateEvent(
  store: Store,
  candidateId: string,
  event: string,
  toStatus: SkillCandidateStatus,
  detail: Json,
  actor: string,
): void {
  recordEvent(store, candidateId, event, null, toStatus, detail, actor);
}

/**
 * Records one real transition event (from_status set, so the state-machine rule applies): the
 * promotion gate writes `promoted` / `rejected` out of `evaluating` this way. The caller owns the
 * status UPDATE — this only appends the guarded event row.
 */
export function recordSkillCandidateTransition(
  store: Store,
  candidateId: string,
  event: string,
  fromStatus: SkillCandidateStatus,
  toStatus: SkillCandidateStatus,
  detail: Json,
  actor: string,
): void {
  recordEvent(store, candidateId, event, fromStatus, toStatus, detail, actor);
}

/**
 * Moves a draft candidate into `evaluating` for one paired evaluation: the only transition
 * pairing activates. Refuses anything not in `draft` (409 skill_candidate_not_draft) and
 * records the `eval_started` event with the evaluation's identity in `detail`.
 */
export function beginSkillCandidateEvaluation(
  store: Store,
  repositoryId: string,
  skillId: string,
  candidateId: string,
  detail: Json,
  actor: string,
): SkillCandidateDetail {
  return store.transaction(() => {
    const row = candidateRow(store, repositoryId, skillId, candidateId);
    if (String(row.status) !== 'draft') fail(409, 'skill_candidate_not_draft', 'status');
    const now = nowIso();
    store.run(
      'UPDATE skill_candidates SET status=?, updated_at=?, updated_by=? WHERE id=?',
      'evaluating', now, actor, candidateId,
    );
    recordEvent(store, candidateId, 'eval_started', 'draft', 'evaluating', detail, actor);
    store.audit(actor, 'skill_candidate.evaluation_started', candidateId, repositoryId);
    return toCandidate(store.get(
      'SELECT c.*, s.origin AS skill_origin FROM skill_candidates c JOIN skills s ON s.id = c.skill_id WHERE c.id=?', candidateId,
    )!);
  });
}

function candidateRow(store: Store, repositoryId: string, skillId: string, candidateId: string): Row {
  if (typeof candidateId !== 'string' || !candidateId) fail(400, 'invalid_skill_candidate_id', 'candidate_id');
  const row = store.get(
    'SELECT c.*, s.origin AS skill_origin FROM skill_candidates c JOIN skills s ON s.id = c.skill_id WHERE c.id=? AND c.repository_id=? AND c.skill_id=?',
    candidateId, repositoryId, skillId,
  );
  if (!row) fail(404, 'skill_candidate_not_found', 'candidate_id');
  return row!;
}

/**
 * Creates one draft candidate: a proposal to add one new version on top of `skillId`'s current
 * `latest_version` (snapshotted as `base_version_id`). The proposal must stay inside the skill's
 * own `.agents/skills/<slug>/` directory; out-of-scope attempts are rejected and audited.
 */
export function createSkillCandidate(
  store: Store,
  repositoryId: string,
  skillId: string,
  input: { files?: unknown },
  actor: string,
): SkillCandidateDetail {
  if (typeof skillId !== 'string' || !SKILL_ID_PATTERN.test(skillId)) fail(400, 'invalid_skill_id', 'skill_id');
  // The target must be a library entry visible from this project (builtin or the project's own).
  const skill = getSkill(store, repositoryId, skillId, { include_content: false }).skill;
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
  return store.transaction(() => {
    store.run(
      `INSERT INTO skill_candidates(id,repository_id,skill_id,slug,base_version_id,base_version,name,description,files,file_count,total_bytes,content_hash,status,created_at,created_by,updated_at,updated_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, repositoryId, skillId, slug, `${skillId}@${baseVersion}`, baseVersion,
      proposal.name, proposal.description, JSON.stringify(proposal.files),
      proposal.file_count, proposal.total_bytes, proposal.content_hash, 'draft', now, actor, now, actor,
    );
    recordEvent(store, id, 'created', null, 'draft', { skill_id: skillId, base_version: baseVersion }, actor);
    store.audit(actor, 'skill_candidate.created', id, repositoryId);
    return toCandidate(store.get(
      'SELECT c.*, s.origin AS skill_origin FROM skill_candidates c JOIN skills s ON s.id = c.skill_id WHERE c.id=?', id,
    )!);
  });
}

/** Lists one skill's candidates, newest first, optionally filtered by status. */
export function listSkillCandidates(
  store: Store,
  repositoryId: string,
  skillId: string,
  options: { status?: unknown; offset?: number; limit?: number } = {},
): { skill_id: string; candidates: SkillCandidateSummary[]; total: number; next_offset: number | null } {
  const where = ['c.repository_id=?', 'c.skill_id=?'];
  const args: (string | number)[] = [repositoryId, skillId];
  // The target skill must be visible from this project, mirroring the skill library API: a skill
  // of another project answers 404 instead of an empty list, so nothing about it leaks.
  getSkill(store, repositoryId, skillId, { include_content: false });
  if (options.status !== undefined && options.status !== null && options.status !== '') {
    if (typeof options.status !== 'string' || !(SKILL_CANDIDATE_STATUSES as readonly string[]).includes(options.status)) {
      fail(400, 'invalid_skill_candidate_status', 'status');
    }
    const status = options.status as string;
    where.push('c.status=?');
    args.push(status);
  }
  const total = Number(store.get(`SELECT count(*) n FROM skill_candidates c WHERE ${where.join(' AND ')}`, ...args)?.n ?? 0);
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const rows = store.all(
    `SELECT c.*, s.origin AS skill_origin FROM skill_candidates c JOIN skills s ON s.id = c.skill_id
     WHERE ${where.join(' AND ')}
     ORDER BY c.created_at DESC, c.id DESC LIMIT ? OFFSET ?`,
    ...args, limit, offset,
  );
  const candidates = rows.map(row => toCandidate(row, { includeContent: false }));
  return { skill_id: skillId, candidates, total, next_offset: offset + candidates.length < total ? offset + candidates.length : null };
}

/** Reads one candidate; file contents ride along only when `includeContent` is not false. */
export function getSkillCandidate(
  store: Store,
  repositoryId: string,
  skillId: string,
  candidateId: string,
  options: { includeContent?: boolean } = {},
): SkillCandidateDetail {
  return toCandidate(candidateRow(store, repositoryId, skillId, candidateId), options);
}

/** Events of one candidate, oldest first: the per-candidate audit trail of every transition. */
export function listSkillCandidateEvents(store: Store, repositoryId: string, skillId: string, candidateId: string): SkillCandidateEvent[] {
  candidateRow(store, repositoryId, skillId, candidateId);
  // `created_at` has millisecond precision: two trail events committed within the same millisecond
  // would otherwise be ordered by the random hex `id`, which is not insertion-ordered and would
  // scramble them; tie-break on `rowid` (insertion order), as elsewhere.
  return store.all('SELECT * FROM skill_candidate_events WHERE candidate_id=? ORDER BY created_at ASC, rowid ASC', candidateId)
    .map(row => ({
      id: String(row.id),
      candidate_id: String(row.candidate_id),
      event: String(row.event),
      from_status: row.from_status == null ? null : String(row.from_status) as SkillCandidateStatus,
      to_status: String(row.to_status) as SkillCandidateStatus,
      detail: parseJsonColumn(row.detail),
      actor: String(row.actor),
      created_at: String(row.created_at),
    }));
}

/**
 * Withdraws a draft candidate with a reason (`draft -> rejected`). An `evaluating` candidate is
 * frozen with its baseline until the promotion gate resolves it, so withdrawal refuses
 * everything that is not in `draft`.
 */
export function withdrawSkillCandidate(
  store: Store,
  repositoryId: string,
  skillId: string,
  candidateId: string,
  input: { reason?: unknown },
  actor: string,
): SkillCandidateDetail {
  const reason = input?.reason;
  if (typeof reason !== 'string' || !reason.trim() || reason.length > SKILL_CANDIDATE_REASON_MAX || reason.includes('\0')) {
    fail(400, 'invalid_skill_candidate_reason', 'reason');
  }
  const withdrawalReason = reason as string;
  return store.transaction(() => {
    const row = candidateRow(store, repositoryId, skillId, candidateId);
    if (String(row.status) !== 'draft') fail(409, 'skill_candidate_not_draft', 'status');
    const now = nowIso();
    store.run(
      'UPDATE skill_candidates SET status=?, rejection_reason=?, updated_at=?, updated_by=? WHERE id=?',
      'rejected', withdrawalReason.trim(), now, actor, candidateId,
    );
    recordEvent(store, candidateId, 'withdrawn', 'draft', 'rejected', { reason: withdrawalReason.trim() }, actor);
    store.audit(actor, 'skill_candidate.withdrawn', candidateId, repositoryId);
    return toCandidate(store.get(
      'SELECT c.*, s.origin AS skill_origin FROM skill_candidates c JOIN skills s ON s.id = c.skill_id WHERE c.id=?', candidateId,
    )!);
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
export function skillCandidatesApi(store: Store, user: Actor, method: string, url: URL, input: Json): Json | undefined {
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
      return listSkillCandidates(store, repo, skillId, { status: url.searchParams.get('status') ?? undefined, offset, limit }) as unknown as Json;
    }
    if (method === 'POST') {
      if (Object.keys(input).some(key => key !== 'files')) fail(400, 'unknown_field');
      return createSkillCandidate(store, repo, skillId, { files: input.files }, user.id) as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  if (action === 'withdraw') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    if (Object.keys(input).some(key => key !== 'reason')) fail(400, 'unknown_field');
    return withdrawSkillCandidate(store, repo, skillId, candidateId, { reason: input.reason }, user.id) as unknown as Json;
  }
  if (action === 'events') {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return { candidate_id: candidateId, events: listSkillCandidateEvents(store, repo, skillId, candidateId) } as unknown as Json;
  }
  if (action) return fail(404, 'not_found');
  if (method === 'GET') return getSkillCandidate(store, repo, skillId, candidateId) as unknown as Json;
  return fail(405, 'method_not_allowed');
}
