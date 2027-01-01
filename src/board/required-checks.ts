import type { Queryable } from '../db/database.js';
import type { Store } from '../storage/database.js';
import { repository, type Actor } from '../app/auth.js';
import { authorize } from '../identity/authorization.js';
import { fail, type Json } from '../core/security.js';
import { Redactor } from '../agent/common.js';
import { GitHub, revokeInstallationToken } from '../github/client.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { readRepository } from '../tasks/repo/reads.js';
import { normalizeRequiredCheckInput } from '../merge-queue/types.js';

export type RequiredCheckSource = 'manual' | 'github_ruleset' | 'github_protection';
export type RequiredCheckConfigSource = RequiredCheckSource | 'unconfigured';

export interface RequiredCheckEntry {
  repository_id: string;
  base_branch: string;
  check_key: string;
  display_name: string;
  source: RequiredCheckSource;
  updated_by: string | null;
  updated_at: string;
}

export interface RequiredCheckCandidate {
  check_key: string;
  name: string;
  kind: 'status' | 'check' | 'workflow' | 'other';
  last_status: string;
  last_conclusion: string | null;
  seen_count: number;
  last_seen_at: string;
}

export interface ResolvedRequiredChecks {
  base_branch: string;
  configured: boolean;
  source: RequiredCheckConfigSource;
  items: RequiredCheckEntry[];
}

const MAX_REQUIRED_CHECKS = 50;
const MAX_CHECK_KEY_LEN = 200;
const MAX_DISPLAY_NAME_LEN = 160;
const MAX_BRANCH_LEN = 200;

function iso(value: unknown): string {
  if (!value) return '';
  if (value instanceof Date) return value.toISOString();
  const s = String(value);
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : s;
}

export function checkKeyKind(checkKey: string): 'status' | 'check' | 'workflow' | 'other' {
  if (checkKey.startsWith('status:')) return 'status';
  if (checkKey.startsWith('check:')) return 'check';
  if (checkKey.startsWith('workflow:')) return 'workflow';
  return 'other';
}

export function displayNameForCheckKey(checkKey: string, explicitName?: string | null): string {
  const trimmed = typeof explicitName === 'string' ? explicitName.replace(/\s+/g, ' ').trim() : '';
  if (trimmed) return trimmed.slice(0, MAX_DISPLAY_NAME_LEN);
  const clean = checkKey.replace(/^(?:status|check|workflow):/, '').trim();
  return (clean || checkKey).slice(0, MAX_DISPLAY_NAME_LEN);
}

export function normalizeBranchName(raw: unknown, fallback = 'main'): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return fallback;
  if (text.length > MAX_BRANCH_LEN || /[\u0000-\u001f\s]/.test(text)) fail(400, 'invalid_base_branch');
  return text;
}

/**
 * Extracts required status check contexts from GitHub `/repos/{full}/rules/branches/{branch}` output.
 * Deduplicates preserving order and drops blank entries.
 */
export function extractRulesetRequiredCheckNames(rules: unknown): string[] {
  if (!Array.isArray(rules)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue;
    const type = String((rule as any).type || '');
    if (type !== 'required_status_checks') continue;
    const checks = (rule as any).parameters?.required_status_checks;
    if (!Array.isArray(checks)) continue;
    for (const item of checks) {
      const ctx = typeof item?.context === 'string' ? item.context.trim() : '';
      if (!ctx || ctx.length > MAX_CHECK_KEY_LEN || seen.has(ctx)) continue;
      seen.add(ctx);
      out.push(ctx);
    }
  }
  return out;
}

/** Extracts required check contexts from classic GitHub branch protection JSON (`checks[].context` / `contexts[]`). */
export function extractProtectionRequiredCheckNames(protection: any): string[] {
  if (!protection || typeof protection !== 'object') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw: unknown) => {
    const ctx = typeof raw === 'string' ? raw.trim() : '';
    if (!ctx || ctx.length > MAX_CHECK_KEY_LEN || seen.has(ctx)) return;
    seen.add(ctx);
    out.push(ctx);
  };
  if (Array.isArray(protection.checks)) {
    for (const entry of protection.checks) add(entry?.context);
  }
  if (Array.isArray(protection.contexts)) {
    for (const ctx of protection.contexts) add(ctx);
  }
  return out;
}

/**
 * Inspects `/repos/{full}/branches/{branch}`'s embedded `protection` object when `/protection/required_status_checks`
 * returned 404:
 * - `protection.enabled === false` (including ruleset-only branches where top-level `protected === true`) -> readable, empty.
 * - `protection.enabled === true` -> readable; `enforcement_level === 'off'` means no required checks, otherwise extracts
 *   `required_status_checks` contexts/checks (visible even to Write-only non-admin tokens).
 * - `protected === false` without a `protection` object -> readable, empty.
 * - Missing/unreadable `protection` on a protected branch -> unreadable (keep stored snapshot, return `synced: false`).
 */
export function inspectBranchProtectionFallback(branchInfo: any): { readable: boolean; checks: string[] } {
  if (!branchInfo || typeof branchInfo !== 'object') return { readable: false, checks: [] };
  const prot = branchInfo.protection;
  if (prot && typeof prot === 'object') {
    if (prot.enabled === false) {
      return { readable: true, checks: [] };
    }
    if (prot.enabled === true) {
      const rsc = prot.required_status_checks;
      if (!rsc || typeof rsc !== 'object') {
        return { readable: true, checks: [] };
      }
      const level = typeof rsc.enforcement_level === 'string' ? rsc.enforcement_level.trim().toLowerCase() : '';
      if (level === 'off') {
        return { readable: true, checks: [] };
      }
      return { readable: true, checks: extractProtectionRequiredCheckNames(rsc) };
    }
  }
  if (branchInfo.protected === false) {
    return { readable: true, checks: [] };
  }
  return { readable: false, checks: [] };
}

/** Resolves a repository's effective base branch from its saved policy or delivery health settings (fallback: `main`). */
export async function resolveRepositoryBaseBranch(store: Store, repositoryId: string): Promise<string> {
  const [policy, health] = await Promise.all([
    readPolicy(store, repositoryId),
    store.pg.sql`SELECT default_branch FROM repository_delivery_health WHERE repository_id=${repositoryId}`,
  ]);
  const fromPolicy = typeof policy?.base_branch === 'string' ? policy.base_branch.trim() : '';
  if (fromPolicy) return fromPolicy;
  const fromHealth = typeof health[0]?.default_branch === 'string' ? String(health[0].default_branch).trim() : '';
  return fromHealth || 'main';
}

/**
 * Batch-reads required check configurations for a set of repositories.
 * Keyed by `repository_id` -> Map<base_branch, RequiredCheckEntry[]>.
 */
export async function loadRequiredChecksByRepo(
  sql: Queryable,
  repositoryIds: string[],
): Promise<Map<string, Map<string, RequiredCheckEntry[]>>> {
  const byRepo = new Map<string, Map<string, RequiredCheckEntry[]>>();
  const unique = [...new Set(repositoryIds.filter(Boolean))];
  if (!unique.length) return byRepo;
  const rows = await sql`SELECT repository_id, base_branch, check_key, display_name, source, updated_by, updated_at
    FROM repository_required_checks
    WHERE repository_id = ANY(${unique}::text[])
    ORDER BY repository_id, base_branch,
      CASE source WHEN 'github_ruleset' THEN 0 WHEN 'github_protection' THEN 1 ELSE 2 END,
      display_name ASC, check_key ASC`;
  for (const r of rows) {
    const repoId = String(r.repository_id);
    const branch = String(r.base_branch);
    let branches = byRepo.get(repoId);
    if (!branches) byRepo.set(repoId, branches = new Map());
    let list = branches.get(branch);
    if (!list) branches.set(branch, list = []);
    const source: RequiredCheckSource = r.source === 'github_ruleset'
      ? 'github_ruleset'
      : r.source === 'github_protection'
        ? 'github_protection'
        : 'manual';
    list.push({
      repository_id: repoId,
      base_branch: branch,
      check_key: String(r.check_key),
      display_name: String(r.display_name || displayNameForCheckKey(String(r.check_key))),
      source,
      updated_by: r.updated_by ? String(r.updated_by) : null,
      updated_at: iso(r.updated_at),
    });
  }
  return byRepo;
}

/**
 * Three-tier resolution for one `(repository_id, base_branch)` pair:
 * 1) GitHub ruleset / classic branch protection snapshot (auto-synced when readable)
 * 2) Project-level manually configured required checks (shared with #609)
 * 3) Neither configured -> `unconfigured` (never fabricates "required checks passed").
 *
 * When a repository has both synced GitHub rules AND extra manual checks, synced GitHub entries come first and any
 * distinct manual entries are merged in without duplicates (keeping the primary source label accurate).
 */
export function resolveRequiredChecksForBranch(
  byBranch: Map<string, RequiredCheckEntry[]> | undefined,
  baseBranch: string,
  fallbackBranch?: string | null,
): ResolvedRequiredChecks {
  const explicitBranch = (baseBranch || '').trim();
  const effectiveBranch = explicitBranch || (fallbackBranch || '').trim() || 'main';
  // Only fall back to `fallbackBranch` when no explicit target branch was supplied (never apply `main`'s gate rules to `release/*`).
  const rows = byBranch?.get(effectiveBranch)
    ?? (!explicitBranch && fallbackBranch && fallbackBranch !== effectiveBranch ? byBranch?.get(fallbackBranch) : undefined)
    ?? [];
  if (!rows.length) {
    return { base_branch: effectiveBranch, configured: false, source: 'unconfigured', items: [] };
  }
  const hasRuleset = rows.some(r => r.source === 'github_ruleset');
  const hasProtection = rows.some(r => r.source === 'github_protection');
  const source: RequiredCheckConfigSource = hasRuleset
    ? 'github_ruleset'
    : hasProtection
      ? 'github_protection'
      : 'manual';
  return {
    base_branch: effectiveBranch,
    configured: true,
    source,
    items: rows,
  };
}

/** Replaces the `manual` required checks for `(repositoryId, baseBranch)` without touching GitHub-synced snapshots. */
export async function saveManualRequiredChecks(
  store: Store,
  repositoryId: string,
  baseBranch: string,
  checks: Array<{ check_key: string; display_name?: string | null }>,
  updatedBy: string | null,
): Promise<void> {
  const branch = normalizeBranchName(baseBranch);
  const dedup = new Map<string, { check_key: string; display_name: string }>();
  for (const entry of checks) {
    const normalized = normalizeRequiredCheckInput({
      check_key: entry?.check_key,
      display_name: entry?.display_name ?? undefined,
      source: 'manual',
    });
    if (!normalized) {
      return fail(400, 'invalid_required_check_key');
    }
    if (!dedup.has(normalized.check_key)) {
      dedup.set(normalized.check_key, {
        check_key: normalized.check_key,
        display_name: normalized.display_name,
      });
    }
  }
  if (dedup.size > MAX_REQUIRED_CHECKS) fail(400, 'too_many_required_checks');

  const now = new Date().toISOString();
  await store.pg.transaction(async sql => {
    await sql`DELETE FROM repository_required_checks
      WHERE repository_id=${repositoryId} AND base_branch=${branch} AND source='manual'`;
    for (const item of dedup.values()) {
      await sql`INSERT INTO repository_required_checks(repository_id, base_branch, check_key, display_name, source, updated_by, updated_at)
        VALUES(${repositoryId}, ${branch}, ${item.check_key}, ${item.display_name}, 'manual', ${updatedBy}, ${now})
        ON CONFLICT (repository_id, base_branch, check_key) DO UPDATE SET
          display_name=excluded.display_name,
          updated_by=excluded.updated_by,
          updated_at=excluded.updated_at`;
    }
  });
}

async function replaceGitHubRequiredChecksSnapshotWithReport(
  store: Store,
  repositoryId: string,
  baseBranch: string,
  source: 'github_ruleset' | 'github_protection',
  checkNames: string[],
  updatedBy: string | null = 'github_sync',
): Promise<{ count: number; skipped: string[] }> {
  const branch = normalizeBranchName(baseBranch);
  const now = new Date().toISOString();
  const seen = new Set<string>();
  const skipped: string[] = [];
  const unique: Array<{ check_key: string; display_name: string }> = [];
  for (const raw of checkNames) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    const normalized = normalizeRequiredCheckInput({ check_key: trimmed, source });
    if (!normalized) {
      if (!skipped.includes(trimmed)) skipped.push(trimmed);
      continue;
    }
    if (seen.has(normalized.check_key)) continue;
    seen.add(normalized.check_key);
    unique.push({ check_key: normalized.check_key, display_name: normalized.display_name });
    if (unique.length >= MAX_REQUIRED_CHECKS) break;
  }
  await store.pg.transaction(async sql => {
    await sql`DELETE FROM repository_required_checks
      WHERE repository_id=${repositoryId} AND base_branch=${branch} AND source IN ('github_ruleset', 'github_protection')`;
    for (const item of unique) {
      await sql`INSERT INTO repository_required_checks(repository_id, base_branch, check_key, display_name, source, updated_by, updated_at)
        VALUES(${repositoryId}, ${branch}, ${item.check_key}, ${item.display_name}, ${source}, ${updatedBy}, ${now})
        ON CONFLICT (repository_id, base_branch, check_key) DO UPDATE SET
          display_name=excluded.display_name,
          source=excluded.source,
          updated_by=excluded.updated_by,
          updated_at=excluded.updated_at
        WHERE repository_required_checks.source <> 'manual'`;
    }
  });
  return { count: unique.length, skipped };
}

/**
 * Replaces the GitHub-synced (`github_ruleset` or `github_protection`) required check snapshot for one branch.
 * Never deletes `manual` rows so Free private repo overrides stay intact.
 */
export async function replaceGitHubRequiredChecksSnapshot(
  store: Store,
  repositoryId: string,
  baseBranch: string,
  source: 'github_ruleset' | 'github_protection',
  checkNames: string[],
  updatedBy: string | null = 'github_sync',
): Promise<number> {
  const { count } = await replaceGitHubRequiredChecksSnapshotWithReport(store, repositoryId, baseBranch, source, checkNames, updatedBy);
  return count;
}

/** Recent distinct `status:*` / `check:*` checks seen in this repository so admins can check them directly in the console. */
export async function listRequiredCheckCandidates(store: Store, repositoryId: string, limit = 100): Promise<RequiredCheckCandidate[]> {
  const rows = await store.pg.sql`SELECT check_key,
      (array_agg(name ORDER BY updated_at DESC))[1] AS name,
      (array_agg(status ORDER BY updated_at DESC))[1] AS last_status,
      (array_agg(conclusion ORDER BY updated_at DESC))[1] AS last_conclusion,
      count(*)::integer AS seen_count,
      max(updated_at) AS last_seen_at
    FROM commit_checks
    WHERE repository_id=${repositoryId}
      AND (check_key LIKE 'status:%' OR check_key LIKE 'check:%')
    GROUP BY check_key
    ORDER BY CASE WHEN check_key LIKE 'status:%' THEN 0 WHEN check_key LIKE 'check:%' THEN 1 ELSE 2 END,
      max(updated_at) DESC, count(*) DESC, check_key ASC
    LIMIT ${Math.max(1, Math.min(200, limit))}`;
  return rows.map(r => {
    const key = String(r.check_key);
    return {
      check_key: key,
      name: String(r.name || displayNameForCheckKey(key)),
      kind: checkKeyKind(key),
      last_status: String(r.last_status || ''),
      last_conclusion: r.last_conclusion ? String(r.last_conclusion) : null,
      seen_count: Number(r.seen_count ?? 1),
      last_seen_at: iso(r.last_seen_at),
    };
  });
}

function canConfigureRepository(user: Actor, repoId: string): boolean {
  try {
    if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
    return true;
  } catch {
    return false;
  }
}

async function buildRequiredChecksPayload(store: Store, user: Actor, repoId: string, requestedBranch?: string | null): Promise<Json> {
  const defaultBranch = await resolveRepositoryBaseBranch(store, repoId);
  const baseBranch = requestedBranch ? normalizeBranchName(requestedBranch, defaultBranch) : defaultBranch;
  const [byRepo, candidates] = await Promise.all([
    loadRequiredChecksByRepo(store.pg.sql, [repoId]),
    listRequiredCheckCandidates(store, repoId),
  ]);
  const resolved = resolveRequiredChecksForBranch(byRepo.get(repoId), baseBranch, defaultBranch);
  return {
    repository_id: repoId,
    base_branch: resolved.base_branch,
    default_branch: defaultBranch,
    configured: resolved.configured,
    source: resolved.source,
    items: resolved.items as unknown as Json[],
    candidates: candidates as unknown as Json[],
    can_configure: canConfigureRepository(user, repoId),
  };
}

/** Explicit admin action: tries reading GitHub branch rulesets and classic branch protection to refresh required checks. */
async function syncFromGitHub(
  store: Store,
  repoId: string,
  baseBranch: string,
  updatedBy: string,
  githubUrl = 'https://api.github.com',
): Promise<{ synced: boolean; source: RequiredCheckConfigSource; count: number; skipped_checks: string[]; message: string }> {
  const repo = await readRepository(store, repoId);
  if (!repo) return fail(404, 'repository_not_found');
  const client = new GitHub(store, repo, new Redactor(), async () => {}, githubUrl);
  client.purpose = 'required_checks_sync';
  const existingSnapshot = async () => {
    const byRepo = await loadRequiredChecksByRepo(store.pg.sql, [repoId]);
    return resolveRequiredChecksForBranch(byRepo.get(repoId), baseBranch);
  };
  const skippedSuffix = (skipped: string[]) => {
    if (!skipped.length) return '';
    const preview = skipped.slice(0, 5).map(s => (s.length > 48 ? `${s.slice(0, 47)}…` : s)).join('、');
    const tail = skipped.length > 5 ? ` 等 ${skipped.length} 项` : '';
    return `（已跳过 ${skipped.length} 项超长或不支持的检查名：${preview}${tail}）`;
  };
  try {
    await client.connect(false, { metadata: 'read' }, { administration: 'read', contents: 'read' }, true);
    const encodedBranch = baseBranch.split('/').map(encodeURIComponent).join('/');

    let rulesReadable = false;
    let rulesetChecks: string[] = [];
    let permissionDenied = false;
    try {
      // `allow404=true`: HTTP 404 returns `null`; HTTP 403/401/5xx throws.
      const rules = await client.request('GET', client.path(`/rules/branches/${encodedBranch}`), undefined, true);
      rulesReadable = true;
      rulesetChecks = extractRulesetRequiredCheckNames(rules);
    } catch {
      if (client.status === 403) permissionDenied = true;
    }
    if (rulesetChecks.length > 0) {
      const { count, skipped } = await replaceGitHubRequiredChecksSnapshotWithReport(store, repoId, baseBranch, 'github_ruleset', rulesetChecks, updatedBy);
      const after = count > 0 ? null : await existingSnapshot();
      return {
        synced: true,
        source: count > 0 ? 'github_ruleset' : after!.source,
        count: count > 0 ? count : after!.items.length,
        skipped_checks: skipped,
        message: `已从 GitHub 分支规则集同步 ${count} 项必需检查${skippedSuffix(skipped)}`,
      };
    }

    let protectionReadable = false;
    let protChecks: string[] = [];
    try {
      // `allow404=true`: HTTP 404 returns `null`; HTTP 403/401/5xx throws.
      // Note: GitHub returns 404 both for ruleset-only branches (where `protected: true, protection.enabled: false`)
      // and for classic-protected branches when the token lacks admin access (where `/branches/{branch}` still exposes
      // `protection.enabled` and `protection.required_status_checks`).
      const protection = await client.request('GET', client.path(`/branches/${encodedBranch}/protection/required_status_checks`), undefined, true);
      if (protection !== null) {
        protectionReadable = true;
        protChecks = extractProtectionRequiredCheckNames(protection);
      } else {
        try {
          const branchInfo = await client.request('GET', client.path(`/branches/${encodedBranch}`), undefined, true);
          const fallback = inspectBranchProtectionFallback(branchInfo);
          if (fallback.readable) {
            protectionReadable = true;
            protChecks = fallback.checks;
          } else if (branchInfo && branchInfo.protected === true) {
            permissionDenied = true;
          }
        } catch {
          if (client.status === 403) permissionDenied = true;
        }
      }
    } catch {
      if (client.status === 403) permissionDenied = true;
    }
    if (protChecks.length > 0) {
      const { count, skipped } = await replaceGitHubRequiredChecksSnapshotWithReport(store, repoId, baseBranch, 'github_protection', protChecks, updatedBy);
      const after = count > 0 ? null : await existingSnapshot();
      return {
        synced: true,
        source: count > 0 ? 'github_protection' : after!.source,
        count: count > 0 ? count : after!.items.length,
        skipped_checks: skipped,
        message: `已从 GitHub 经典分支保护同步 ${count} 项必需检查${skippedSuffix(skipped)}`,
      };
    }

    // Only clear stored GitHub snapshots when BOTH rulesets and classic branch protection were read cleanly (200/404).
    if (rulesReadable && protectionReadable) {
      await replaceGitHubRequiredChecksSnapshot(store, repoId, baseBranch, 'github_ruleset', [], updatedBy);
      const after = await existingSnapshot();
      return {
        synced: true,
        source: after.source,
        count: after.items.length,
        skipped_checks: [],
        message: `GitHub 分支 ${baseBranch} 未配置必需检查；如需展示门禁状态，可在下方手动勾选必需检查`,
      };
    }

    const current = await existingSnapshot();
    return {
      synced: false,
      source: current.source,
      count: current.items.length,
      skipped_checks: [],
      message: permissionDenied
        ? `无法从 GitHub 读取分支 ${baseBranch} 的分支保护或规则集（缺少 administration: read 权限或属于私有免费仓限制）；已保留现有配置，请在下方手动勾选必需检查`
        : `暂时无法完整读取分支 ${baseBranch} 的 GitHub 规则集与分支保护；已保留现有配置，可稍后重试或在下方手动勾选必需检查`,
    };
  } catch {
    const current = await existingSnapshot();
    return {
      synced: false,
      source: current.source,
      count: current.items.length,
      skipped_checks: [],
      message: `暂时无法连接 GitHub 读取分支 ${baseBranch} 的必需检查配置；已保留现有配置，可稍后重试或直接在下方手动勾选`,
    };
  } finally {
    if (client.token) await revokeInstallationToken(githubUrl, client.token).catch(() => false);
  }
}

/** Serves `GET/PUT /api/repositories/:id/required-checks` and `POST /api/repositories/:id/required-checks/sync`. */
export async function requiredChecksApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  body: Json,
  githubUrl?: string,
): Promise<Json | undefined> {
  const m = /^\/api\/repositories\/([^/]+)\/required-checks(?:\/(sync))?$/.exec(url.pathname);
  if (!m) return undefined;
  const repoId = decodeURIComponent(m[1]!);
  const sub = m[2] || '';
  repository(store, user, repoId);

  if (method === 'GET' && !sub) {
    const requestedBranch = url.searchParams.get('branch')?.trim() || null;
    return buildRequiredChecksPayload(store, user, repoId, requestedBranch);
  }

  if (method === 'PUT' && !sub) {
    if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
    const allowedKeys = new Set(['base_branch', 'checks']);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !allowedKeys.has(k))) {
      return fail(400, 'invalid_required_checks_payload');
    }
    const bodyObj = body as Record<string, unknown>;
    if (!Array.isArray(bodyObj.checks)) return fail(400, 'invalid_required_checks_payload');
    const defaultBranch = await resolveRepositoryBaseBranch(store, repoId);
    const baseBranch = bodyObj.base_branch !== undefined && bodyObj.base_branch !== null && String(bodyObj.base_branch).trim()
      ? normalizeBranchName(bodyObj.base_branch, defaultBranch)
      : defaultBranch;
    const checks: Array<{ check_key: string; display_name?: string | null }> = [];
    for (const raw of bodyObj.checks) {
      if (typeof raw === 'string') {
        checks.push({ check_key: raw });
      } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const rec = raw as Record<string, unknown>;
        const rawAllowed = new Set(['check_key', 'display_name']);
        if (Object.keys(rec).some(k => !rawAllowed.has(k))) fail(400, 'invalid_required_checks_payload');
        checks.push({
          check_key: typeof rec.check_key === 'string' ? rec.check_key : '',
          display_name: typeof rec.display_name === 'string' ? rec.display_name : null,
        });
      } else {
        fail(400, 'invalid_required_checks_payload');
      }
    }
    await saveManualRequiredChecks(store, repoId, baseBranch, checks, user.username);
    store.audit(user.username, 'required_checks.updated', `${baseBranch}:${checks.length}`, repoId);
    return buildRequiredChecksPayload(store, user, repoId, baseBranch);
  }

  if (method === 'POST' && sub === 'sync') {
    if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
    const allowedKeys = new Set(['base_branch']);
    if (body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).some(k => !allowedKeys.has(k))) {
      fail(400, 'invalid_required_checks_payload');
    }
    const defaultBranch = await resolveRepositoryBaseBranch(store, repoId);
    const baseBranch = body && typeof body === 'object' && !Array.isArray(body) && typeof (body as any).base_branch === 'string' && (body as any).base_branch.trim()
      ? normalizeBranchName((body as any).base_branch, defaultBranch)
      : defaultBranch;
    const syncResult = await syncFromGitHub(store, repoId, baseBranch, user.username, githubUrl);
    store.audit(user.username, 'required_checks.synced', `${baseBranch}:${syncResult.source}:${syncResult.count}`, repoId);
    const payload = await buildRequiredChecksPayload(store, user, repoId, baseBranch);
    return { ...payload, sync: syncResult };
  }

  return undefined;
}
