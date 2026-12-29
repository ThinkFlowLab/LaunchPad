import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import type { Row, Store } from '../storage/database.js';
import { Redactor, TaskError } from '../agent/common.js';
import { configuredRedactor, publicContent } from '../core/redaction.js';
import { HttpError, randomId, type Json } from '../core/security.js';
import { GitHub } from '../github/client.js';
import { validateProxyTarget } from '../github/gateway.js';
import { autoMergePolicy, directBranchWrites } from '../github/merge-policy.js';
import {
  decodedPath,
  githubWrite,
  routeTier,
  writeMethods,
  writePath,
  writeRoute,
} from '../github/write.js';
import { writesForScope } from '../github/write-repo.js';
import { ceilingTitles, covers, projectCeiling } from '../projects/ceiling.js';
import { grantTierToCeiling, type GithubPermissionGrant } from '../projects/permission-grant.js';
import { readPolicy } from '../projects/repo/configuration.js';
import {
  BOARD_TASK_DATA_ALLOWED_EXTENSIONS,
  decodeBoardDataContent,
  saveBoardDataBatch,
  validateBoardDataPath,
} from '../public-board/data.js';
import { matchesBranchPattern } from '../public-board/extension-triggers.js';
import type { PublicBoards } from '../public-board/service.js';
import { getBoardTaskDataRule } from '../public-board/task-data.js';
import {
  normalizeDispatchRef,
  recordBotWorkflowDispatch,
  validateWorkflowDispatchPolicy,
  WORKFLOW_DISPATCH_LIMITS,
} from '../tasks/workflow-dispatch.js';
import { oldSql } from '../db/old-sql.js';
import { readAccount } from '../tasks/repo/reads.js';
import {
  AUTOMATION_SCRIPT_LIMITS,
  type AutomationScriptHostHandlers,
  type AutomationScriptHostResponse,
  type AutomationScriptPlannedWrite,
} from '../events/index.js';
import type { EventTriggerSpec } from './types.js';

const ALLOWED_BOARD_EXT_SET = new Set<string>(BOARD_TASK_DATA_ALLOWED_EXTENSIONS);

/** Scope string used in `github_writes` ledger for deterministic automation script writes. */
export function automationScriptWriteScope(triggerId: string, dedupKey: string): string {
  return `event_trigger:${triggerId}:${dedupKey}`;
}

export interface TriggerWriteReceipt {
  key: string;
  method: string;
  path: string;
  state: string;
  status: number | null;
  html_url: string | null;
}

/**
 * Reads already-recorded write receipts from the `github_writes` ledger for a `(triggerId, dedupKey)`
 * execution scope so a fallback `dev` task never duplicates writes the script already performed.
 */
export async function readTriggerWriteReceipts(
  store: Store,
  triggerId: string,
  dedupKey: string,
): Promise<TriggerWriteReceipt[]> {
  const rows = await writesForScope(store, automationScriptWriteScope(triggerId, dedupKey), true);
  return rows.map(r => ({
    key: String(r.key),
    method: String(r.method),
    path: String(r.path),
    state: String(r.state),
    status: r.status != null ? Number(r.status) : null,
    html_url: r.html_url ? String(r.html_url) : null,
  }));
}

const API_ROOT_PREFIX_RE = /^\/(?:search|repos|repositories|graphql|orgs|users|user|app|installation)(?:\/|$)/i;

/**
 * Adapts a script read path to the GitHub API root path validated by the shared `validateProxyTarget`.
 * Preserves existing repository-relative REST GET paths (`/pulls/123`, `/commits/<sha>/pulls`, ...) while passing
 * `/search/*` and explicit API-root paths (`/repos/...`, `/repositories/...`, `/orgs/...`, `/graphql`, etc.) directly
 * to `validateProxyTarget` so cross-repo paths and unscoped searches are rejected fail-closed without prefixing.
 */
export function resolveScriptReadApiPath(rawPath: string, repoFullName: string): string {
  const pathname = rawPath.split('?')[0] ?? '';
  if (API_ROOT_PREFIX_RE.test(pathname)) {
    return rawPath;
  }
  const encodedRepo = repoFullName.split('/').map(encodeURIComponent).join('/');
  return `/repos/${encodedRepo}${rawPath}`;
}

function searchItemsMatchRepository(data: unknown, repoFullName: string): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const items = (data as Record<string, unknown>).items;
  if (!Array.isArray(items)) return false;
  const expectedLower = repoFullName.toLowerCase();
  const expectedSuffix = `/repos/${expectedLower}`;
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const rec = item as Record<string, unknown>;
    let verified = false;
    if (typeof rec.repository_url === 'string' && rec.repository_url.trim()) {
      const normalized = rec.repository_url.trim().replace(/\/+$/, '').toLowerCase();
      if (!normalized.endsWith(expectedSuffix)) return false;
      verified = true;
    }
    const repoObj = rec.repository;
    if (repoObj && typeof repoObj === 'object' && typeof (repoObj as any).full_name === 'string' && String((repoObj as any).full_name).trim()) {
      if (String((repoObj as any).full_name).trim().toLowerCase() !== expectedLower) return false;
      verified = true;
    }
    if (!verified) return false;
  }
  return true;
}

function normalizeScriptWorkflowPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let val = raw.trim().replace(/^\/+/, '');
  if (!val) return null;
  if (!val.includes('/')) val = `.github/workflows/${val}`;
  if (
    val.length > 180
    || !val.startsWith('.github/workflows/')
    || !/^\.github\/workflows\/[A-Za-z0-9._-]+\.(?:ya?ml)$/i.test(val)
    || val.includes('..')
  ) {
    return null;
  }
  return val;
}

function workflowBasename(workflow: string): string {
  const slash = workflow.lastIndexOf('/');
  return (slash >= 0 ? workflow.slice(slash + 1) : workflow).toLowerCase();
}

function bodyPreviewOf(body: unknown, redactor: Redactor): Json | undefined {
  if (body === undefined || body === null) return undefined;
  try {
    const clean = publicContent(body as Json, redactor) as Json;
    const raw = JSON.stringify(clean);
    if (raw.length <= 1024) return clean;
    return { truncated: true, bytes: Buffer.byteLength(raw, 'utf8') };
  } catch {
    return undefined;
  }
}

export interface CreateAutomationScriptHostOptions {
  store: Store;
  repository: Row;
  triggerId: string;
  scriptRevision: number;
  dedupKey: string;
  spec: EventTriggerSpec;
  permissions: GithubPermissionGrant;
  dryRun: boolean;
  githubUrl?: string;
  boards?: PublicBoards;
  readCache?: Map<string, AutomationScriptHostResponse>;
  now?: () => number;
}

export interface AutomationScriptHostSession {
  handlers: AutomationScriptHostHandlers;
  plannedWrites: AutomationScriptPlannedWrite[];
  dispose: () => Promise<void>;
}

/**
 * Creates the controlled Host Capability Bridge for a QuickJS deterministic automation script:
 * - `ctx.github.read`: single-repo REST GET + strictly `repo:<owner>/<repo>` scoped `/search/{issues,code,commits}`, validated by shared `src/github/gateway.ts` `validateProxyTarget`, <= 256 KiB, redacted.
 * - `ctx.github.graphql`: single-repo read-only GraphQL (`github_app` single-repo installation tokens only; `bot_account` user tokens fail-closed), validated by shared `validateProxyTarget` (no mutations, strict repo root scoping), <= 256 KiB, redacted.
 * - `ctx.github.write`: 100% delegates to `src/github/write.ts` (same tier/ceiling/auto_merge_policy/workflows/mergeQueue/idempotency).
 * - `ctx.workflow.dispatch`: enforces `workflow_dispatch` capability + policy whitelist + ceiling >= issue + anti-self-recursion recording.
 * - `ctx.board.write`: enforces `board_data` capability + rule whitelist + path/ext/size/secret scan.
 * Under `dryRun: true`, zero external writes or disk mutations occur; every write call is validated against live policies and recorded in `plannedWrites`.
 */
export function createAutomationScriptHostHandlers(
  opts: CreateAutomationScriptHostOptions,
): AutomationScriptHostSession {
  const { store, repository, triggerId, scriptRevision, dedupKey, spec, permissions, dryRun } = opts;
  const projectId = String(repository.id);
  const repoFullName = String(repository.full_name || '');
  const redactor = new Redactor();
  for (const val of configuredRedactor(store, projectId).values) redactor.add(val);
  const plannedWrites: AutomationScriptPlannedWrite[] = [];
  const issuedClients: GitHub[] = [];
  let readClient: GitHub | null = null;
  let readClientConnecting: Promise<GitHub> | null = null;
  const nowFn = opts.now ?? Date.now;
  const writeScope = automationScriptWriteScope(triggerId, dedupKey);

  const getReadClient = async (): Promise<GitHub> => {
    if (readClient) return readClient;
    if (!readClientConnecting) {
      readClientConnecting = (async () => {
        const gh = new GitHub(store, repository, redactor, async () => {}, opts.githubUrl);
        gh.purpose = 'automation_script_read';
        await gh.connect(false, undefined, {
          contents: 'read',
          issues: 'read',
          pull_requests: 'read',
          actions: 'read',
          checks: 'read',
          statuses: 'read',
          metadata: 'read',
        });
        issuedClients.push(gh);
        readClient = gh;
        return gh;
      })();
    }
    return readClientConnecting;
  };

  const githubRead = async (args: { method: unknown; path: unknown }): Promise<AutomationScriptHostResponse> => {
    const method = typeof args?.method === 'string' ? args.method.trim().toUpperCase() : '';
    if (method !== 'GET') {
      return { ok: false, status: 400, error: 'invalid_arguments', detail: 'ctx.github.read supports only method "GET".' };
    }
    const rawInput = typeof args?.path === 'string' ? args.path.trim() : '';
    if (!rawInput || rawInput.length > 2048 || !rawInput.startsWith('/')) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_arguments',
        detail: 'ctx.github.read requires a repository-relative or /search/{issues,code,commits} path starting with "/".',
      };
    }
    const apiPath = resolveScriptReadApiPath(rawInput, repoFullName);
    const checked = validateProxyTarget('GET', apiPath, Buffer.alloc(0), {
      readOnly: true,
      allowedRepoFullName: repoFullName,
      allowedRepoId: projectId,
      allowGraphql: false,
      allowAuxiliaryPaths: false,
    });
    if (!checked.ok) {
      return { ok: false, status: checked.status, error: checked.error, detail: checked.message };
    }

    const cacheKey = `${projectId}:GET:${apiPath}`;
    const cached = opts.readCache?.get(cacheKey);
    if (cached) return cached;

    try {
      const gh = await getReadClient();
      const liveApiPath = resolveScriptReadApiPath(rawInput, gh.fullName);
      const liveChecked = validateProxyTarget('GET', liveApiPath, Buffer.alloc(0), {
        readOnly: true,
        allowedRepoFullName: gh.fullName,
        allowedRepoId: projectId,
        allowGraphql: false,
        allowAuxiliaryPaths: false,
      });
      if (!liveChecked.ok) {
        return { ok: false, status: liveChecked.status, error: liveChecked.error, detail: liveChecked.message };
      }

      const data = await gh.request('GET', liveApiPath, undefined, true);
      const status = gh.status || (data === null ? 404 : 200);
      if (data === null && status === 404) {
        const res: AutomationScriptHostResponse = {
          ok: false,
          status: 404,
          error: 'github_http_404',
          detail: `GitHub resource not found: ${rawInput}`,
        };
        opts.readCache?.set(cacheKey, res);
        return res;
      }
      if (liveChecked.cleanPath.startsWith('/search/') && !searchItemsMatchRepository(data, gh.fullName)) {
        return {
          ok: false,
          status: 403,
          error: 'github_search_repository_mismatch',
          detail: `GitHub search response contained items outside ${gh.fullName}.`,
        };
      }
      const cleanData = publicContent(data as Json, redactor);
      if (Buffer.byteLength(JSON.stringify(cleanData ?? null), 'utf8') > AUTOMATION_SCRIPT_LIMITS.max_read_response_bytes) {
        return {
          ok: false,
          status: 413,
          error: 'github_response_too_large',
          detail: `GitHub read response exceeded ${AUTOMATION_SCRIPT_LIMITS.max_read_response_bytes} bytes.`,
        };
      }
      const res: AutomationScriptHostResponse = { ok: true, status, data: cleanData };
      opts.readCache?.set(cacheKey, res);
      return res;
    } catch (error) {
      if (error instanceof TaskError) {
        const status = Number(/^github_(?:http|permission)_(\d+)$/.exec(error.code)?.[1]) || (error.code === 'github_rate_limited' ? 429 : 502);
        return { ok: false, status, error: error.code, detail: redactor.text(error.detail || error.message) };
      }
      return {
        ok: false,
        status: 502,
        error: 'github_read_failed',
        detail: redactor.text(error instanceof Error ? error.message : 'GitHub read failed'),
      };
    }
  };

  const githubGraphql = async (args: { query: unknown; variables?: unknown }): Promise<AutomationScriptHostResponse> => {
    const query = typeof args?.query === 'string' ? args.query.trim() : '';
    if (!query) {
      return { ok: false, status: 400, error: 'invalid_arguments', detail: 'ctx.github.graphql requires a non-empty GraphQL query string.' };
    }
    if (Buffer.byteLength(query, 'utf8') > 32 * 1024) {
      return { ok: false, status: 400, error: 'invalid_arguments', detail: 'GraphQL query exceeds 32 KiB limit.' };
    }
    let variables: Record<string, unknown> = {};
    if (args?.variables !== undefined && args?.variables !== null) {
      if (typeof args.variables !== 'object' || Array.isArray(args.variables)) {
        return { ok: false, status: 400, error: 'invalid_arguments', detail: 'ctx.github.graphql variables must be a plain JSON object.' };
      }
      variables = args.variables as Record<string, unknown>;
    }
    const payloadBuf = Buffer.from(JSON.stringify({ query, variables }), 'utf8');
    if (payloadBuf.length > 64 * 1024) {
      return { ok: false, status: 400, error: 'invalid_arguments', detail: 'GraphQL request payload exceeds 64 KiB limit.' };
    }

    // Fail-closed: GraphQL single-repository isolation depends on a single-repository GitHub App installation token.
    // bot_account user tokens can read other repositories visible to that user and are explicitly refused.
    const account = await readAccount(store, String(repository.account_id), true);
    const isGithubApp = account?.type === 'github_app';
    const checked = validateProxyTarget('POST', '/graphql', payloadBuf, {
      readOnly: true,
      allowedRepoFullName: repoFullName,
      allowedRepoId: projectId,
      allowGraphql: isGithubApp,
      strictGraphqlRepoScope: true,
      allowAuxiliaryPaths: false,
    });
    if (!checked.ok) {
      return { ok: false, status: checked.status, error: checked.error, detail: checked.message };
    }

    const cacheDigest = createHash('sha256').update(payloadBuf).digest('hex');
    const cacheKey = `${projectId}:GRAPHQL:${cacheDigest}`;
    const cached = opts.readCache?.get(cacheKey);
    if (cached) return cached;

    try {
      const gh = await getReadClient();
      const liveChecked = validateProxyTarget('POST', '/graphql', payloadBuf, {
        readOnly: true,
        allowedRepoFullName: gh.fullName,
        allowedRepoId: projectId,
        allowGraphql: gh.isAppInstallation,
        strictGraphqlRepoScope: true,
        allowAuxiliaryPaths: false,
      });
      if (!liveChecked.ok) {
        return { ok: false, status: liveChecked.status, error: liveChecked.error, detail: liveChecked.message };
      }

      const data = await gh.graphql(query, variables);
      const cleanData = publicContent((data ?? null) as Json, redactor);
      if (Buffer.byteLength(JSON.stringify(cleanData ?? null), 'utf8') > AUTOMATION_SCRIPT_LIMITS.max_read_response_bytes) {
        return {
          ok: false,
          status: 413,
          error: 'github_response_too_large',
          detail: `GitHub GraphQL response exceeded ${AUTOMATION_SCRIPT_LIMITS.max_read_response_bytes} bytes.`,
        };
      }
      const res: AutomationScriptHostResponse = { ok: true, status: gh.status || 200, data: cleanData };
      opts.readCache?.set(cacheKey, res);
      return res;
    } catch (error) {
      if (error instanceof TaskError) {
        const status = Number(/^github_(?:http|permission)_(\d+)$/.exec(error.code)?.[1])
          || (error.code === 'github_permission_graphql' ? 403 : error.code === 'github_rate_limited' ? 429 : 502);
        return { ok: false, status, error: error.code, detail: redactor.text(error.detail || error.message) };
      }
      return {
        ok: false,
        status: 502,
        error: 'github_graphql_failed',
        detail: redactor.text(error instanceof Error ? error.message : 'GitHub GraphQL failed'),
      };
    }
  };

  const githubWriteHandler = async (args: Record<string, unknown>): Promise<AutomationScriptHostResponse> => {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, status: 400, error: 'invalid_arguments', detail: 'ctx.github.write requires { method, path, key, body? }.' };
    }
    const allowedKeys = new Set(['method', 'path', 'body', 'key', 'merge_request']);
    if (Object.keys(args).some(k => !allowedKeys.has(k))) {
      return { ok: false, status: 400, error: 'invalid_arguments', detail: 'ctx.github.write accepts only method, path, body, key, and merge_request.' };
    }

    if (dryRun) {
      const method = String(args.method ?? '').toUpperCase();
      const path = writePath(args.path);
      const key = typeof args.key === 'string' ? args.key.trim() : '';
      const pushPlan = (plan: AutomationScriptPlannedWrite): AutomationScriptHostResponse => {
        plannedWrites.push(plan);
        return plan.allowed
          ? { ok: true, dry_run: true, status: 200, data: { planned: true, method: plan.method, path: plan.path, key: plan.key } }
          : { ok: false, dry_run: true, status: 403, error: plan.error ?? 'write_refused', detail: plan.detail };
      };
      if (!(writeMethods as readonly string[]).includes(method) || !path || !key || key.length > 120) {
        return pushPlan({
          kind: 'github.write',
          allowed: false,
          method,
          path: typeof args.path === 'string' ? args.path : undefined,
          key: key || undefined,
          error: 'invalid_arguments',
          detail: 'ctx.github.write requires valid method (POST/PATCH/PUT/DELETE), repository-relative path without query, and key (<=120 chars).',
        });
      }
      const entry = writeRoute(method, path);
      if (!entry) {
        return pushPlan({
          kind: 'github.write',
          allowed: false,
          method,
          path,
          key,
          error: 'github_write_route_unsupported',
          detail: `${method} ${path} is not a supported repository write route.`,
        });
      }
      if (entry.resource === 'contents' && /^\/contents\/\.github\/workflows(?:\/|$)/i.test(decodedPath(path))) {
        return pushPlan({
          kind: 'github.write',
          allowed: false,
          method,
          path,
          key,
          error: 'github_workflow_write_forbidden',
          detail: 'github_write never modifies .github/workflows/.',
        });
      }
      const needed = routeTier(entry, args.body);
      const policy = await readPolicy(store, projectId);
      if (!policy?.enabled) {
        return pushPlan({
          kind: 'github.write',
          allowed: false,
          method,
          path,
          key,
          needed_tier: needed,
          error: 'project_disabled',
          detail: 'This project is disabled.',
        });
      }
      const ceiling = projectCeiling(store, projectId, policy);
      if (!covers(ceiling, needed)) {
        return pushPlan({
          kind: 'github.write',
          allowed: false,
          method,
          path,
          key,
          needed_tier: needed,
          error: 'capability_ceiling',
          detail: `Project capability_ceiling is ${ceiling} (${ceilingTitles[ceiling]}); ${method} ${path} needs ${needed} (${ceilingTitles[needed]}).`,
        });
      }
      const ruleTier = grantTierToCeiling(permissions.github_write_tier);
      if (!covers(ruleTier, needed)) {
        return pushPlan({
          kind: 'github.write',
          allowed: false,
          method,
          path,
          key,
          needed_tier: needed,
          error: 'github_write_tier_insufficient',
          detail: `Rule github_write_tier is ${permissions.github_write_tier} (${ceilingTitles[ruleTier]}); ${method} ${path} needs ${needed} (${ceilingTitles[needed]}).`,
        });
      }
      if (entry.direct && !directBranchWrites(store, projectId, policy)) {
        return pushPlan({
          kind: 'github.write',
          allowed: false,
          method,
          path,
          key,
          needed_tier: needed,
          error: 'direct_branch_writes_disabled',
          detail: 'Direct branch writes are disabled on this project.',
        });
      }
      if (entry.merge) {
        const mergePolicy = autoMergePolicy(store, projectId, policy);
        if (mergePolicy === 'disallow' && !(typeof args.merge_request === 'string' && args.merge_request.trim())) {
          return pushPlan({
            kind: 'github.write',
            allowed: false,
            method,
            path,
            key,
            needed_tier: needed,
            error: 'auto_merge_not_allowed',
            detail: 'Project auto_merge_policy is disallow; PUT /pulls/{n}/merge requires a maintainer merge_request.',
          });
        }
      }
      return pushPlan({
        kind: 'github.write',
        allowed: true,
        method,
        path,
        key,
        needed_tier: needed,
        body_preview: bodyPreviewOf(args.body, redactor),
      });
    }

    // Live execution: 100% reuse src/github/write.ts!
    try {
      const result = await githubWrite(
        {
          store,
          repository,
          redactor,
          guard: async () => {},
          apiUrl: opts.githubUrl,
          scope: writeScope,
          actor: {
            kind: 'script',
            role: 'automation_script',
            trigger_id: triggerId,
            script_revision: scriptRevision,
          },
          tier: () => grantTierToCeiling(permissions.github_write_tier),
        },
        args,
      );
      if (result && typeof result === 'object' && 'error' in result && result.error) {
        const code = String(result.error);
        const status = Number(/^github_(?:http|permission)_(\d+)$/.exec(code)?.[1])
          || (code === 'capability_ceiling' || code === 'github_write_tier_insufficient' || code === 'github_workflow_write_forbidden' || code === 'auto_merge_not_allowed' ? 403 : 400);
        return {
          ok: false,
          status,
          error: code,
          detail: typeof result.detail === 'string' ? result.detail : code,
          data: result,
        };
      }
      return {
        ok: true,
        status: Number(result?.status) || 200,
        replayed: Boolean(result?.replayed),
        data: result,
      };
    } catch (error) {
      if (error instanceof TaskError) {
        const status = Number(/^github_(?:http|permission)_(\d+)$/.exec(error.code)?.[1]) || (error.code === 'github_rate_limited' ? 429 : 502);
        return { ok: false, status, error: error.code, detail: redactor.text(error.detail || error.message) };
      }
      return {
        ok: false,
        status: 500,
        error: 'github_write_failed',
        detail: redactor.text(error instanceof Error ? error.message : 'GitHub write failed'),
      };
    }
  };

  const workflowDispatch = async (args: Record<string, unknown>): Promise<AutomationScriptHostResponse> => {
    const pushDry = (plan: AutomationScriptPlannedWrite): AutomationScriptHostResponse => {
      plannedWrites.push(plan);
      return plan.allowed
        ? { ok: true, dry_run: true, status: 200, run_id: null, html_url: null, dispatched_at: new Date(nowFn()).toISOString() }
        : { ok: false, dry_run: true, status: 403, error: plan.error ?? 'workflow_dispatch_refused', detail: plan.detail };
    };
    if (!permissions.capabilities.includes('workflow_dispatch')) {
      const msg = 'Rule does not hold the workflow_dispatch capability.';
      return dryRun
        ? pushDry({ kind: 'workflow.dispatch', allowed: false, error: 'capability_missing', detail: msg })
        : { ok: false, status: 403, error: 'capability_missing', detail: msg };
    }
    const policyRow = await readPolicy(store, projectId);
    if (!policyRow?.enabled) {
      const msg = 'Project is disabled.';
      return dryRun
        ? pushDry({ kind: 'workflow.dispatch', allowed: false, error: 'project_disabled', detail: msg })
        : { ok: false, status: 403, error: 'project_disabled', detail: msg };
    }
    const ceiling = projectCeiling(store, projectId, policyRow);
    if (!covers(ceiling, 'issue')) {
      const msg = `Project capability_ceiling is ${ceiling}; workflow_dispatch requires issue.`;
      return dryRun
        ? pushDry({ kind: 'workflow.dispatch', allowed: false, error: 'capability_ceiling', detail: msg })
        : { ok: false, status: 403, error: 'capability_ceiling', detail: msg };
    }
    let dispatchPolicy;
    try {
      dispatchPolicy = validateWorkflowDispatchPolicy(spec.script?.workflow_dispatch_policy);
    } catch {
      const msg = 'Rule has no valid script.workflow_dispatch_policy configured.';
      return dryRun
        ? pushDry({ kind: 'workflow.dispatch', allowed: false, error: 'workflow_dispatch_policy_missing', detail: msg })
        : { ok: false, status: 403, error: 'workflow_dispatch_policy_missing', detail: msg };
    }

    const wf = normalizeScriptWorkflowPath(args?.workflow);
    const key = typeof args?.key === 'string' ? args.key.trim() : '';
    const reason = typeof args?.reason === 'string' && args.reason.trim() ? args.reason.trim().slice(0, 500) : `script:${triggerId}`;
    let ref: string;
    try {
      ref = normalizeDispatchRef(args?.ref, 'ref');
    } catch {
      const msg = 'Invalid workflow dispatch ref.';
      return dryRun
        ? pushDry({ kind: 'workflow.dispatch', allowed: false, workflow: wf ?? undefined, error: 'invalid_arguments', detail: msg })
        : { ok: false, status: 400, error: 'invalid_arguments', detail: msg };
    }
    if (!wf || !key || key.length > WORKFLOW_DISPATCH_LIMITS.max_key_length) {
      const msg = 'ctx.workflow.dispatch requires valid workflow, ref, and key (<=120 chars).';
      return dryRun
        ? pushDry({ kind: 'workflow.dispatch', allowed: false, workflow: wf ?? undefined, ref, key: key || undefined, error: 'invalid_arguments', detail: msg })
        : { ok: false, status: 400, error: 'invalid_arguments', detail: msg };
    }
    if (!dispatchPolicy.allowed_workflows.some(w => w.toLowerCase() === wf.toLowerCase())) {
      const msg = `Workflow "${wf}" is not in allowed_workflows (${dispatchPolicy.allowed_workflows.join(', ')}).`;
      return dryRun
        ? pushDry({ kind: 'workflow.dispatch', allowed: false, workflow: wf, ref, key, error: 'workflow_not_allowed', detail: msg })
        : { ok: false, status: 403, error: 'workflow_not_allowed', detail: msg };
    }
    if (dispatchPolicy.allowed_refs?.length && !dispatchPolicy.allowed_refs.some(pat => matchesBranchPattern(ref, pat))) {
      const msg = `Ref "${ref}" is not in allowed_refs (${dispatchPolicy.allowed_refs.join(', ')}).`;
      return dryRun
        ? pushDry({ kind: 'workflow.dispatch', allowed: false, workflow: wf, ref, key, error: 'ref_not_allowed', detail: msg })
        : { ok: false, status: 403, error: 'ref_not_allowed', detail: msg };
    }

    let cleanInputs: Record<string, string> | undefined;
    let inputsDigest = '';
    if (args?.inputs !== undefined && args?.inputs !== null) {
      if (typeof args.inputs !== 'object' || Array.isArray(args.inputs)) {
        return { ok: false, status: 400, error: 'invalid_arguments', detail: 'inputs must be a flat JSON object.' };
      }
      const entries = Object.entries(args.inputs as Record<string, unknown>);
      if (entries.length > WORKFLOW_DISPATCH_LIMITS.max_inputs_keys) {
        return { ok: false, status: 400, error: 'invalid_arguments', detail: `inputs exceeds ${WORKFLOW_DISPATCH_LIMITS.max_inputs_keys} keys.` };
      }
      cleanInputs = {};
      for (const [k, v] of entries) {
        if (!['string', 'number', 'boolean'].includes(typeof v)) {
          return { ok: false, status: 400, error: 'invalid_arguments', detail: `Input "${k}" must be string/number/boolean.` };
        }
        const strVal = String(v);
        if (redactor.contains(Buffer.from(strVal, 'utf8'))) {
          return { ok: false, status: 400, error: 'workflow_dispatch_secret_in_inputs', detail: `Input "${k}" contains a registered credential.` };
        }
        cleanInputs[k] = strVal;
      }
      inputsDigest = createHash('sha256').update(JSON.stringify(cleanInputs)).digest('hex');
    }

    if (dryRun) {
      return pushDry({
        kind: 'workflow.dispatch',
        allowed: true,
        workflow: wf,
        ref,
        key,
        body_preview: cleanInputs ? (cleanInputs as Json) : undefined,
      });
    }

    const db = oldSql(store.pg);
    const fullKey = `script:${triggerId}:${dedupKey}:${key}`;
    const existing = await db.get(
      "SELECT * FROM bot_workflow_dispatches WHERE repository_id=? AND dispatch_key=? AND state='sent' ORDER BY dispatched_at_ms DESC LIMIT 1",
      projectId,
      fullKey,
    );
    if (existing) {
      return {
        ok: true,
        replayed: true,
        status: 200,
        run_id: existing.run_id != null ? Number(existing.run_id) : null,
        html_url: existing.html_url ? String(existing.html_url) : null,
        dispatched_at: new Date(Number(existing.dispatched_at_ms)).toISOString(),
      };
    }

    const nowMs = nowFn();
    const dispatchId = await recordBotWorkflowDispatch(store, {
      repositoryId: projectId,
      taskId: null,
      triggerId,
      source: 'task',
      dispatchKey: fullKey,
      workflow: wf,
      ref,
      inputsDigest,
      state: 'inflight',
      dispatchedAtMs: nowMs,
    });
    const gh = new GitHub(store, repository, redactor, async () => {}, opts.githubUrl);
    gh.purpose = 'automation_script_workflow_dispatch';
    try {
      await gh.connect(true, undefined, { actions: 'write' });
      const response = await gh.request(
        'POST',
        gh.path(`/actions/workflows/${encodeURIComponent(workflowBasename(wf))}/dispatches`),
        { ref, return_run_details: true, ...(cleanInputs ? { inputs: cleanInputs } : {}) },
      );
      const runId = Number.isSafeInteger(Number(response?.workflow_run_id)) && Number(response.workflow_run_id) > 0
        ? Number(response.workflow_run_id)
        : null;
      const htmlUrl = typeof response?.html_url === 'string' && /^https:\/\//.test(response.html_url) ? response.html_url : null;
      await db.run(
        "UPDATE bot_workflow_dispatches SET state='sent', run_id=?, html_url=?, updated_at=? WHERE id=?",
        runId,
        htmlUrl,
        new Date().toISOString(),
        dispatchId,
      );
      store.audit(`script:${triggerId}`, 'actions.workflow_dispatch', `${wf}@${ref}${runId ? ` #${runId}` : ''} (${reason.slice(0, 120)})`, projectId);
      return { ok: true, status: gh.status || 200, run_id: runId, html_url: htmlUrl, dispatched_at: new Date(nowMs).toISOString() };
    } catch (error) {
      await db.run("UPDATE bot_workflow_dispatches SET state='failed', updated_at=? WHERE id=?", new Date().toISOString(), dispatchId);
      const msg = error instanceof TaskError ? error.detail || error.message : error instanceof Error ? error.message : 'workflow_dispatch failed';
      return { ok: false, status: 502, error: error instanceof TaskError ? error.code : 'workflow_dispatch_failed', detail: redactor.text(msg) };
    } finally {
      await gh.revokeTokens('automation_script_workflow_dispatch');
    }
  };

  const boardWrite = async (args: Record<string, unknown>): Promise<AutomationScriptHostResponse> => {
    const pushDry = (plan: AutomationScriptPlannedWrite): AutomationScriptHostResponse => {
      plannedWrites.push(plan);
      return plan.allowed
        ? { ok: true, dry_run: true, status: 200, path: plan.path, bytes: 0 }
        : { ok: false, dry_run: true, status: 403, error: plan.error ?? 'board_write_refused', detail: plan.detail };
    };
    if (!permissions.capabilities.includes('board_data')) {
      const msg = 'Rule does not hold the board_data capability.';
      return dryRun
        ? pushDry({ kind: 'board.write', allowed: false, error: 'capability_missing', detail: msg })
        : { ok: false, status: 403, error: 'capability_missing', detail: msg };
    }
    const allowedIds = spec.script?.board_data_rule_ids ?? [];
    const ruleId = typeof args?.rule_id === 'string' && args.rule_id.trim()
      ? args.rule_id.trim()
      : allowedIds.length === 1
        ? allowedIds[0]!
        : '';
    if (!ruleId || !allowedIds.includes(ruleId)) {
      const msg = `Board data rule "${ruleId || '(missing)'}" is not authorized for this trigger.`;
      return dryRun
        ? pushDry({ kind: 'board.write', allowed: false, rule_id: ruleId || undefined, error: 'board_data_rule_not_allowed', detail: msg })
        : { ok: false, status: 403, error: 'board_data_rule_not_allowed', detail: msg };
    }
    const rule = await getBoardTaskDataRule(store, projectId, ruleId);
    if (!rule || !rule.enabled) {
      const msg = `Board data rule "${ruleId}" was not found or is disabled.`;
      return dryRun
        ? pushDry({ kind: 'board.write', allowed: false, rule_id: ruleId, error: 'board_data_rule_not_allowed', detail: msg })
        : { ok: false, status: 403, error: 'board_data_rule_not_allowed', detail: msg };
    }
    let cleanPath: string;
    try {
      cleanPath = validateBoardDataPath(args?.path, 'path');
    } catch {
      const msg = 'Invalid board data path.';
      return dryRun
        ? pushDry({ kind: 'board.write', allowed: false, rule_id: ruleId, error: 'invalid_board_data_path', detail: msg })
        : { ok: false, status: 400, error: 'invalid_board_data_path', detail: msg };
    }
    if (cleanPath !== rule.path_prefix && !cleanPath.startsWith(`${rule.path_prefix}/`)) {
      const msg = `Path "${cleanPath}" is outside rule path_prefix "${rule.path_prefix}/".`;
      return dryRun
        ? pushDry({ kind: 'board.write', allowed: false, rule_id: ruleId, path: cleanPath, error: 'board_task_data_path_forbidden', detail: msg })
        : { ok: false, status: 403, error: 'board_task_data_path_forbidden', detail: msg };
    }
    const ext = extname(cleanPath).toLowerCase();
    if (!ext || !ALLOWED_BOARD_EXT_SET.has(ext) || !rule.allowed_extensions.includes(ext as any)) {
      const msg = `Extension "${ext}" is not allowed by board data rule "${rule.name}".`;
      return dryRun
        ? pushDry({ kind: 'board.write', allowed: false, rule_id: ruleId, path: cleanPath, error: 'board_task_data_extension_forbidden', detail: msg })
        : { ok: false, status: 403, error: 'board_task_data_extension_forbidden', detail: msg };
    }
    let bytes: Buffer;
    try {
      bytes = decodeBoardDataContent(args?.content, args?.encoding ?? 'utf8');
    } catch {
      const msg = 'Invalid board data content or encoding.';
      return dryRun
        ? pushDry({ kind: 'board.write', allowed: false, rule_id: ruleId, path: cleanPath, error: 'invalid_arguments', detail: msg })
        : { ok: false, status: 400, error: 'invalid_arguments', detail: msg };
    }
    if (bytes.length > rule.max_file_bytes) {
      const msg = `Content size (${bytes.length}) exceeds rule max_file_bytes (${rule.max_file_bytes}).`;
      return dryRun
        ? pushDry({ kind: 'board.write', allowed: false, rule_id: ruleId, path: cleanPath, error: 'board_data_file_too_large', detail: msg })
        : { ok: false, status: 413, error: 'board_data_file_too_large', detail: msg };
    }
    if (redactor.contains(bytes)) {
      const msg = 'Content contains a registered secret and was blocked fail-closed.';
      return dryRun
        ? pushDry({ kind: 'board.write', allowed: false, rule_id: ruleId, path: cleanPath, error: 'board_data_secret_blocked', detail: msg })
        : { ok: false, status: 400, error: 'board_data_secret_blocked', detail: msg };
    }

    if (dryRun) {
      return pushDry({
        kind: 'board.write',
        allowed: true,
        rule_id: ruleId,
        path: cleanPath,
        body_preview: { bytes: bytes.length },
      });
    }

    const boardDirectory = opts.boards?.directory;
    if (!boardDirectory) {
      return { ok: false, status: 503, error: 'board_service_unavailable', detail: 'Public board storage is not configured.' };
    }
    try {
      const saved = await saveBoardDataBatch(
        store,
        boardDirectory,
        projectId,
        [{ path: cleanPath, bytes }],
        `script:${triggerId}`,
        { allowOverwrite: rule.allow_overwrite, maxFileBytes: rule.max_file_bytes },
      );
      opts.boards?.pokeExtensions();
      const file = saved.files[0]!;
      return {
        ok: true,
        status: 200,
        upload_id: `bsw_${randomId().slice(0, 12)}`,
        path: file.path,
        bytes: file.bytes,
      };
    } catch (error) {
      const code = error instanceof HttpError ? error.code : 'board_data_write_failed';
      return { ok: false, status: error instanceof HttpError ? error.status : 500, error: code, detail: `Board data write failed (${code}).` };
    }
  };

  const handlers: AutomationScriptHostHandlers = {
    githubRead,
    githubGraphql,
    githubWrite: githubWriteHandler,
    workflowDispatch,
    boardWrite,
    getPlannedWrites: () => [...plannedWrites],
    redactor,
  };

  const dispose = async () => {
    for (const gh of issuedClients) {
      await gh.revokeTokens('automation_script_read').catch(() => {});
    }
    issuedClients.length = 0;
    readClient = null;
    readClientConnecting = null;
  };

  return { handlers, plannedWrites, dispose };
}
