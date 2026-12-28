import type { Queryable } from '../db/database.js';
import type { Store } from '../storage/database.js';
import { fail } from '../core/security.js';
import { lockProjectConfiguration } from '../projects/repo/configuration.js';
import { defaultApprovalPolicy, type ApprovalMode, type ApprovalPolicyDocument } from './types.js';
import { parseApprovalPolicy } from './policy.js';

export const MAX_CHANGE_NOTE_CHARS = 500;

export interface ApprovalPolicyRevisionSummary {
  repository_id: string;
  revision: number;
  active: boolean;
  mode: ApprovalMode;
  risk_type_count: number;
  change_note: string;
  actor_id: string | null;
  created_at: string;
}

export interface ApprovalPolicyRevision extends ApprovalPolicyRevisionSummary {
  document: ApprovalPolicyDocument;
}

export interface StoredApprovalPolicy {
  repository_id: string;
  active_revision: number;
  source: 'stored' | 'default';
  updated_at: string | null;
  updated_by: string | null;
  policy: ApprovalPolicyDocument;
}

function parseDocument(raw: unknown): ApprovalPolicyDocument {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return parseApprovalPolicy(value);
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function changeNote(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') return fail(400, 'approval_policy_invalid', undefined, { errors: ['change_note must be a string'] });
  if (raw.length > MAX_CHANGE_NOTE_CHARS) {
    return fail(400, 'approval_policy_invalid', undefined, { errors: [`change_note must be at most ${MAX_CHANGE_NOTE_CHARS} characters`] });
  }
  return raw;
}

function summary(row: Record<string, unknown>, document: ApprovalPolicyDocument): ApprovalPolicyRevisionSummary {
  return {
    repository_id: String(row.repository_id),
    revision: Number(row.revision),
    active: row.active === true || row.active === 1,
    mode: document.mode,
    risk_type_count: document.risk_types.length,
    change_note: String(row.change_note ?? ''),
    actor_id: row.actor_id ? String(row.actor_id) : null,
    created_at: iso(row.created_at) ?? '',
  };
}

/** Reads a project's active approval policy, falling back to the safe shadow default when none was saved. */
export async function readApprovalPolicy(store: Store, repositoryId: string): Promise<StoredApprovalPolicy> {
  const [row] = await store.pg.sql`
    SELECT h.active_revision, h.updated_at, h.updated_by, r.document::text AS document
    FROM approval_policy_heads h
    JOIN approval_policy_revisions r ON r.repository_id=h.repository_id AND r.revision=h.active_revision
    WHERE h.repository_id=${repositoryId}`;
  if (!row) {
    return {
      repository_id: repositoryId,
      active_revision: 0,
      source: 'default',
      updated_at: null,
      updated_by: null,
      policy: defaultApprovalPolicy(),
    };
  }
  return {
    repository_id: repositoryId,
    active_revision: Number(row.active_revision),
    source: 'stored',
    updated_at: iso(row.updated_at),
    updated_by: row.updated_by ? String(row.updated_by) : null,
    policy: parseDocument(row.document),
  };
}

export async function listApprovalPolicyRevisions(store: Store, repositoryId: string): Promise<ApprovalPolicyRevisionSummary[]> {
  const rows = await store.pg.sql`
    SELECT r.repository_id, r.revision, r.document::text AS document, r.change_note, r.actor_id, r.created_at,
      (h.active_revision = r.revision) AS active
    FROM approval_policy_revisions r
    LEFT JOIN approval_policy_heads h ON h.repository_id=r.repository_id
    WHERE r.repository_id=${repositoryId}
    ORDER BY r.revision DESC`;
  return rows.map(row => summary(row, parseDocument(row.document)));
}

export async function readApprovalPolicyRevision(store: Store, repositoryId: string, revision: number): Promise<ApprovalPolicyRevision | undefined> {
  const [row] = await store.pg.sql`
    SELECT r.repository_id, r.revision, r.document::text AS document, r.change_note, r.actor_id, r.created_at,
      (h.active_revision = r.revision) AS active
    FROM approval_policy_revisions r
    LEFT JOIN approval_policy_heads h ON h.repository_id=r.repository_id
    WHERE r.repository_id=${repositoryId} AND r.revision=${revision}`;
  if (!row) return undefined;
  const document = parseDocument(row.document);
  return { ...summary(row, document), document };
}

async function appendRevision(
  store: Store,
  sql: Queryable,
  repositoryId: string,
  policy: ApprovalPolicyDocument,
  actorId: string | null,
  note: string,
): Promise<{ revision: number; policy: ApprovalPolicyDocument }> {
  const [max] = await sql`SELECT coalesce(max(revision), 0)::int AS revision FROM approval_policy_revisions WHERE repository_id=${repositoryId}`;
  const revision = Number(max?.revision ?? 0) + 1;
  await sql`INSERT INTO approval_policy_revisions(repository_id, revision, document, change_note, actor_id)
    VALUES(${repositoryId}, ${revision}, ${JSON.stringify(policy)}::text::jsonb, ${note}, ${actorId})`;
  await sql`INSERT INTO approval_policy_heads(repository_id, active_revision, updated_at, updated_by)
    VALUES(${repositoryId}, ${revision}, now(), ${actorId})
    ON CONFLICT(repository_id) DO UPDATE SET active_revision=EXCLUDED.active_revision, updated_at=now(), updated_by=EXCLUDED.updated_by`;
  // No cached copy of this table exists; the change notification keeps any observer of project configuration coherent.
  await store.changes.changed('approval_policy');
  return { revision, policy };
}

/** Validates and appends a new policy revision, making it active. History is append-only. */
export async function saveApprovalPolicy(
  store: Store,
  repositoryId: string,
  input: unknown,
  actorId: string | null,
  rawNote?: unknown,
): Promise<{ revision: number; policy: ApprovalPolicyDocument }> {
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    return saveApprovalPolicyWithin(store, sql, repositoryId, input, actorId, rawNote);
  });
}

/**
 * The validation and the append of `saveApprovalPolicy`, inside a transaction the caller opened and locked with
 * `lockProjectConfiguration`. A change proposal of the policy (`assistant/proposal.ts`) applies through here, so an
 * application and a save meet exactly the same rules.
 */
export async function saveApprovalPolicyWithin(
  store: Store,
  sql: Queryable,
  repositoryId: string,
  input: unknown,
  actorId: string | null,
  rawNote?: unknown,
): Promise<{ revision: number; policy: ApprovalPolicyDocument }> {
  const policy = parseApprovalPolicy(input);
  const note = changeNote(rawNote);
  return appendRevision(store, sql, repositoryId, policy, actorId, note);
}

/**
 * Rolls back to an earlier revision by appending a new revision with that revision's document (history is never
 * rewritten). Returns null when the target revision does not exist.
 */
export async function rollbackApprovalPolicy(
  store: Store,
  repositoryId: string,
  targetRevision: number,
  actorId: string | null,
  rawNote?: unknown,
): Promise<{ revision: number; policy: ApprovalPolicyDocument; rolled_back_from: number } | null> {
  const note = changeNote(rawNote);
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const [target] = await sql`SELECT document::text AS document FROM approval_policy_revisions
      WHERE repository_id=${repositoryId} AND revision=${targetRevision}`;
    if (!target) return null;
    // Re-validate under the current build: an old revision that no longer meets today's rules cannot be restored.
    const policy = parseDocument(target.document);
    const effectiveNote = note || `rollback to revision ${targetRevision}`;
    const saved = await appendRevision(store, sql, repositoryId, policy, actorId, effectiveNote);
    return { ...saved, rolled_back_from: targetRevision };
  });
}
