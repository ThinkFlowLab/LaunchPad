import type { Store } from '../storage/database.js';
import { fail, randomId } from '../core/security.js';

/**
 * Channel-agnostic personal GitHub capabilities controlled at the source personal identity layer.
 * Every personal write path checks this single source table — never channel-specific switches. Today the
 * `interactive` trigger is only the Feishu merge confirmation card (`pr.merge`); review comments, approvals,
 * change requests and labels are only written by personal delegates with the `autonomous` trigger.
 */
export const PERSONAL_GITHUB_CAPABILITIES = [
  'pr.review.comment',
  'pr.review.approve',
  'pr.review.request_changes',
  'pr.label.write',
  'pr.merge',
] as const;

export type PersonalGitHubCapability = (typeof PERSONAL_GITHUB_CAPABILITIES)[number];

export const PERSONAL_GRANT_MODES = ['disabled', 'interactive', 'autonomous'] as const;
export type PersonalGrantMode = (typeof PERSONAL_GRANT_MODES)[number];

export type PersonalTriggerMode = 'interactive' | 'autonomous';

export interface PersonalPermissionConstraints {
  /** Optional user-configured allowlist for `pr.label.write` (never hardcoded by LaunchPad). */
  label_allowlist?: string[];
}

export interface PersonalGitHubPermissionEntry {
  id: string;
  principal_id: string;
  account_id: string;
  repository_id: string | null;
  capability: PersonalGitHubCapability;
  grant_mode: PersonalGrantMode;
  constraints: PersonalPermissionConstraints;
  updated_at: string;
}

export interface PersonalGitHubPermissionInput {
  account_id: string;
  repository_id?: string | null;
  capability: PersonalGitHubCapability;
  grant_mode: PersonalGrantMode;
  constraints?: PersonalPermissionConstraints | null;
}

/**
 * One change in a save request. `inherit` is accepted only for a repository override and deletes that row, so the
 * capability falls back to the working-App default (or the default `disabled`) instead of being pinned explicitly.
 */
export type PersonalGitHubPermissionChange =
  | PersonalGitHubPermissionInput
  | { account_id: string; repository_id: string; capability: PersonalGitHubCapability; grant_mode: 'inherit'; constraints: PersonalPermissionConstraints };

export interface PersonalGitHubPermissionSaveResult {
  /** Rows written with an explicit mode. */
  permissions: PersonalGitHubPermissionEntry[];
  /** Repository overrides removed by `inherit` changes (only rows that existed). */
  inherited: { account_id: string; repository_id: string; capability: PersonalGitHubCapability }[];
}

export interface PersonalPermissionDecision {
  allowed: boolean;
  reason?: string;
  effective_mode: PersonalGrantMode;
  source: 'repository_override' | 'account_default' | 'default_disabled';
  constraints: PersonalPermissionConstraints;
}

const CAPABILITY_SET = new Set<string>(PERSONAL_GITHUB_CAPABILITIES);
const GRANT_MODE_SET = new Set<string>(PERSONAL_GRANT_MODES);
const MAX_LABEL_ALLOWLIST = 50;
const MAX_LABEL_LENGTH = 100;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function normalizePersonalPermissionConstraints(
  capability: PersonalGitHubCapability,
  raw: unknown,
): PersonalPermissionConstraints {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    fail(400, 'invalid_personal_permission_constraints', 'constraints');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== 'label_allowlist') {
      fail(400, 'invalid_personal_permission_constraints', `constraints.${key}`);
    }
  }
  if (obj.label_allowlist === undefined || obj.label_allowlist === null) return {};
  if (capability !== 'pr.label.write') {
    fail(400, 'invalid_personal_permission_constraints', 'constraints.label_allowlist');
  }
  if (!Array.isArray(obj.label_allowlist) || obj.label_allowlist.length > MAX_LABEL_ALLOWLIST) {
    return fail(400, 'invalid_personal_permission_constraints', 'constraints.label_allowlist');
  }
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const item of obj.label_allowlist as unknown[]) {
    if (typeof item !== 'string') return fail(400, 'invalid_personal_permission_constraints', 'constraints.label_allowlist');
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_LABEL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
      fail(400, 'invalid_personal_permission_constraints', 'constraints.label_allowlist');
    }
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    labels.push(trimmed);
  }
  return labels.length ? { label_allowlist: labels } : {};
}

export function validatePersonalPermissionInput(raw: unknown): PersonalGitHubPermissionChange {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(400, 'invalid_personal_permission');
  }
  const input = raw as Record<string, unknown>;
  const accountId = typeof input.account_id === 'string' ? input.account_id.trim() : '';
  if (!accountId || accountId.length > 64) fail(400, 'invalid_account_id', 'account_id');
  const repositoryId = input.repository_id === undefined || input.repository_id === null || input.repository_id === ''
    ? null
    : typeof input.repository_id === 'string' ? input.repository_id.trim() : '';
  if (repositoryId === '' || (repositoryId && repositoryId.length > 64)) {
    fail(400, 'invalid_repository_id', 'repository_id');
  }
  const capability = typeof input.capability === 'string' ? input.capability.trim() : '';
  if (!CAPABILITY_SET.has(capability)) {
    fail(400, 'invalid_personal_capability', 'capability');
  }
  const grantMode = typeof input.grant_mode === 'string' ? input.grant_mode.trim() : '';
  if (grantMode === 'inherit') {
    // The working-App default is the top of the chain: it has nothing to inherit from.
    if (!repositoryId) fail(400, 'personal_inherit_requires_repository', 'repository_id');
    if (input.constraints !== undefined && input.constraints !== null
      && (typeof input.constraints !== 'object' || Array.isArray(input.constraints) || Object.keys(input.constraints).length)) {
      fail(400, 'invalid_personal_permission_constraints', 'constraints');
    }
    return { account_id: accountId, repository_id: repositoryId!, capability: capability as PersonalGitHubCapability, grant_mode: 'inherit', constraints: {} };
  }
  if (!GRANT_MODE_SET.has(grantMode)) {
    fail(400, 'invalid_personal_grant_mode', 'grant_mode');
  }
  // Platform safety floor: pr.merge can never be granted for unattended autonomous delegates.
  if (capability === 'pr.merge' && grantMode === 'autonomous') {
    fail(400, 'personal_merge_autonomous_forbidden', 'grant_mode');
  }
  const constraints = normalizePersonalPermissionConstraints(capability as PersonalGitHubCapability, input.constraints);
  return {
    account_id: accountId,
    repository_id: repositoryId,
    capability: capability as PersonalGitHubCapability,
    grant_mode: grantMode as PersonalGrantMode,
    constraints,
  };
}

function toPermissionEntry(row: Record<string, any>): PersonalGitHubPermissionEntry {
  const rawConstraints = row.constraints && typeof row.constraints === 'object' && !Array.isArray(row.constraints)
    ? row.constraints as PersonalPermissionConstraints
    : {};
  return {
    id: String(row.id),
    principal_id: String(row.principal_id),
    account_id: String(row.account_id),
    repository_id: row.repository_id == null ? null : String(row.repository_id),
    capability: String(row.capability) as PersonalGitHubCapability,
    grant_mode: String(row.grant_mode) as PersonalGrantMode,
    constraints: rawConstraints,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

/** Lists all configured personal GitHub permission entries owned by `principalId`. */
export async function listPersonalGitHubPermissions(
  store: Store,
  principalId: string,
  filter: { accountId?: string | null; repositoryId?: string | null } = {},
): Promise<PersonalGitHubPermissionEntry[]> {
  const sql = store.pg.sql;
  const rows = await sql`
    SELECT id, principal_id, account_id, repository_id, capability, grant_mode, constraints, updated_at
    FROM personal_github_permissions
    WHERE principal_id = ${principalId}
      ${filter.accountId ? sql`AND account_id = ${filter.accountId}` : sql``}
      ${filter.repositoryId !== undefined
        ? (filter.repositoryId === null ? sql`AND repository_id IS NULL` : sql`AND (repository_id IS NULL OR repository_id = ${filter.repositoryId})`)
        : sql``}
    ORDER BY account_id, repository_id NULLS FIRST, capability
  `;
  return rows.map(r => toPermissionEntry(r));
}

/**
 * Applies one or more personal GitHub permission changes owned strictly by `principalId`, in one transaction:
 * explicit modes are upserted, `inherit` deletes the caller's own repository override row for that capability.
 * Validates that every referenced `account_id` (and optional `repository_id` belonging to it) exists.
 */
export async function savePersonalGitHubPermissions(
  store: Store,
  principalId: string,
  rawEntries: unknown,
  actor: string,
): Promise<PersonalGitHubPermissionSaveResult> {
  if (!Array.isArray(rawEntries) || !rawEntries.length || rawEntries.length > 100) {
    return fail(400, 'invalid_personal_permissions', 'permissions');
  }
  const entries = rawEntries.map(validatePersonalPermissionInput);
  const accountIds: string[] = [...new Set(entries.map(e => e.account_id))];
  const repoIds: string[] = [...new Set(entries.map(e => e.repository_id).filter((id): id is string => id !== null))];

  return store.pg.transaction(async sql => {
    const accounts = await sql`SELECT id, type FROM accounts WHERE id = ANY(${accountIds}::text[])`;
    const accountById = new Map(accounts.map(a => [String(a.id), String(a.type)]));
    for (const accId of accountIds) {
      const type = accountById.get(accId);
      if (!type) fail(404, 'github_app_not_found', 'account_id');
      if (type !== 'github_app') fail(400, 'personal_delegation_requires_github_app', 'account_id');
    }
    if (repoIds.length) {
      const repos = await sql`SELECT id, account_id FROM repositories WHERE id = ANY(${repoIds}::text[])`;
      const repoAccount = new Map(repos.map(r => [String(r.id), String(r.account_id)]));
      for (const entry of entries) {
        if (!entry.repository_id) continue;
        const boundAccount = repoAccount.get(entry.repository_id);
        if (!boundAccount) fail(404, 'repository_not_found', 'repository_id');
        if (boundAccount !== entry.account_id) fail(400, 'repository_account_mismatch', 'repository_id');
      }
    }

    const now = new Date();
    const saved: PersonalGitHubPermissionEntry[] = [];
    const inherited: PersonalGitHubPermissionSaveResult['inherited'] = [];
    for (const entry of entries) {
      if (entry.grant_mode === 'inherit') {
        const removed = await sql`
          DELETE FROM personal_github_permissions
          WHERE principal_id = ${principalId}
            AND account_id = ${entry.account_id}
            AND repository_id = ${entry.repository_id}
            AND capability = ${entry.capability}
          RETURNING id
        `;
        if (!removed.length) continue;
        inherited.push({ account_id: entry.account_id, repository_id: entry.repository_id, capability: entry.capability });
        store.audit(
          actor,
          'personal_github_permission.inherited',
          `${entry.account_id}:${entry.repository_id}:${entry.capability}`,
          entry.repository_id,
        );
        continue;
      }
      const [existing] = await sql`
        SELECT id FROM personal_github_permissions
        WHERE principal_id = ${principalId}
          AND account_id = ${entry.account_id}
          AND COALESCE(repository_id, '') = ${entry.repository_id ?? ''}
          AND capability = ${entry.capability}
        FOR UPDATE
      `;
      if (existing) {
        const [updated] = await sql`
          UPDATE personal_github_permissions
          SET grant_mode = ${entry.grant_mode}, constraints = ${sql.json(entry.constraints as any)}, updated_at = ${now}
          WHERE id = ${existing.id}
          RETURNING *
        `;
        saved.push(toPermissionEntry(updated!));
      } else {
        const id = 'pgp_' + randomId().slice(0, 20);
        const [inserted] = await sql`
          INSERT INTO personal_github_permissions (id, principal_id, account_id, repository_id, capability, grant_mode, constraints, updated_at)
          VALUES (${id}, ${principalId}, ${entry.account_id}, ${entry.repository_id ?? null}, ${entry.capability}, ${entry.grant_mode}, ${sql.json(entry.constraints as any)}, ${now})
          RETURNING *
        `;
        saved.push(toPermissionEntry(inserted!));
      }
      store.audit(
        actor,
        'personal_github_permission.updated',
        `${entry.account_id}:${entry.repository_id ?? '*'}:${entry.capability}=${entry.grant_mode}`,
        entry.repository_id ?? undefined,
      );
    }
    return { permissions: saved, inherited };
  });
}

/**
 * Authoritative single-point permission evaluation for any personal GitHub write action.
 * Precedence: per-repository override > working-App default > default `disabled`.
 * Mode hierarchy:
 * - `autonomous` grant covers BOTH `autonomous` and `interactive` triggers (except `pr.merge`, which is forbidden for `autonomous`).
 * - `interactive` grant covers ONLY `interactive` triggers (real-time explicit user action from Feishu, Web, etc.).
 * - `disabled` denies all triggers.
 */
export async function evaluatePersonalGitHubPermission(
  store: Store,
  params: {
    principalId: string;
    accountId: string;
    repositoryId: string;
    capability: PersonalGitHubCapability;
    triggerMode: PersonalTriggerMode;
    labels?: readonly string[];
  },
): Promise<PersonalPermissionDecision> {
  const { principalId, accountId, repositoryId, capability, triggerMode, labels } = params;
  // Code-level enforcement mirroring the DB CHECK constraint.
  if (capability === 'pr.merge' && triggerMode === 'autonomous') {
    return {
      allowed: false,
      reason: 'personal_merge_autonomous_forbidden',
      effective_mode: 'disabled',
      source: 'default_disabled',
      constraints: {},
    };
  }

  const rows = await store.pg.sql`
    SELECT id, principal_id, account_id, repository_id, capability, grant_mode, constraints, updated_at
    FROM personal_github_permissions
    WHERE principal_id = ${principalId}
      AND account_id = ${accountId}
      AND capability = ${capability}
      AND (repository_id IS NULL OR repository_id = ${repositoryId})
  `;
  const repoOverride = rows.find(r => r.repository_id !== null && String(r.repository_id) === repositoryId);
  const appDefault = rows.find(r => r.repository_id === null);
  const chosen = repoOverride ?? appDefault ?? null;

  if (!chosen) {
    return {
      allowed: false,
      reason: 'personal_capability_disabled',
      effective_mode: 'disabled',
      source: 'default_disabled',
      constraints: {},
    };
  }

  const entry = toPermissionEntry(chosen);
  const source = repoOverride ? 'repository_override' : 'account_default';
  if (entry.grant_mode === 'disabled') {
    return {
      allowed: false,
      reason: 'personal_capability_disabled',
      effective_mode: 'disabled',
      source,
      constraints: entry.constraints,
    };
  }
  if (triggerMode === 'autonomous' && entry.grant_mode !== 'autonomous') {
    return {
      allowed: false,
      reason: 'personal_capability_requires_interactive',
      effective_mode: entry.grant_mode,
      source,
      constraints: entry.constraints,
    };
  }
  if (capability === 'pr.label.write' && labels && labels.length) {
    const allowlist = entry.constraints.label_allowlist;
    if (Array.isArray(allowlist) && allowlist.length > 0) {
      const allowedLower = new Set(allowlist.map(l => l.toLowerCase()));
      const disallowed = labels.find(l => !allowedLower.has(String(l).trim().toLowerCase()));
      if (disallowed !== undefined) {
        return {
          allowed: false,
          reason: 'personal_label_not_allowlisted',
          effective_mode: entry.grant_mode,
          source,
          constraints: entry.constraints,
        };
      }
    }
  }
  return {
    allowed: true,
    effective_mode: entry.grant_mode,
    source,
    constraints: entry.constraints,
  };
}
