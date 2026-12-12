import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { SECRET_GRANT_RE, type SecretGrantPayload } from '../../runner/secret-config.mjs';
import { HttpError, fields, object } from '../core/security.js';
import type { Store } from '../storage/database.js';
import {
  SECRET_VAR_NAME_RE,
  addProjectSecretVariables,
  listProjectSecretEnvironments,
  projectSecretEnvironments,
  projectSecretsConsolePath,
  resolveProjectSecretEnv,
  resolveProjectSecretValue,
  validateSecretEnvironmentName,
  validateSecretVariableName,
} from './secrets.js';

export type { SecretGrantPayload };

export interface EphemeralSecretEnvironment {
  /** Reserved internal environment name starting with `__` (never collides with user environments, omitted from list). */
  name: string;
  variables: Record<string, string>;
}

export interface ProjectSecretGrantOptions {
  store: Store;
  repository: string;
  task: string;
  role?: string;
  trusted: boolean;
  live: () => boolean;
  /** Optional explicit allowlist of environment names (case-insensitive). Empty array denies all persisted environments. */
  allowedEnvironments?: readonly string[];
  /** Whether /v1/secrets/add is permitted for this grant (default true). Read-only board collections set false. */
  allowAdd?: boolean;
  /** Optional in-memory ephemeral environment (e.g. single-repo read-only GitHub token) cleared on revoke. */
  ephemeralEnvironment?: EphemeralSecretEnvironment;
}

export interface AssistantSecretProject {
  id: string;
  full_name: string;
}

export interface AssistantSecretProvider {
  subject: string;
  actorId: string;
  repository?: string | null;
  defaultProject?: string | null;
  resolveProjects: () => AssistantSecretProject[];
  verify?: () => void | Promise<void>;
  live: () => boolean;
}

export interface AssistantSecretGrantOptions extends AssistantSecretProvider {
  store: Store;
}

interface BaseSecretGrant {
  store: Store;
  key: string;
  auditActor: string;
  live: () => boolean;
  closed: boolean;
}

interface ProjectSecretGrant extends BaseSecretGrant {
  kind: 'project';
  repository: string;
  trusted: boolean;
  allowedEnvironments?: Set<string>;
  allowAdd: boolean;
  ephemeralEnvironment?: {
    name: string;
    nameLower: string;
    variables: Map<string, { name: string; value: string }>;
  };
}

interface AssistantSecretGrant extends BaseSecretGrant {
  kind: 'assistant';
  actorId: string;
  defaultProject: string | null;
  resolveProjects: () => AssistantSecretProject[];
  verify?: () => void | Promise<void>;
}

type SecretGrant = ProjectSecretGrant | AssistantSecretGrant;

const MAX_GATEWAY_SECRET_BODY_BYTES = 1024 * 1024;
const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');

function normalizeProjectSelector(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed || null;
}

function matchProject(projects: readonly AssistantSecretProject[], selector: string): AssistantSecretProject | null {
  const lower = selector.toLowerCase();
  return projects.find(p => p.id === selector || p.full_name.toLowerCase() === lower) ?? null;
}

/**
 * Runtime secret access controller (#1464).
 * Issues short-lived opaque grants (`rsec_...`) bound to a live project run or a project administrator's
 * management assistant turn, serves `/v1/secrets/{list,get,env,add}` over the control-plane gateway socket
 * (transparently relayed to remote compute nodes via `NodeModelProxy`), and re-checks live run/permission
 * state on every call. Secret plaintext never lands on container disk.
 */
export class SecretAccess {
  private grants = new Map<string, SecretGrant>();

  issue(options: ProjectSecretGrantOptions): { payload: SecretGrantPayload; close: () => void } {
    const secret = 'rsec_' + randomBytes(32).toString('base64url');
    const key = digest(secret);
    const repoRow = options.store.directory.project(options.repository);
    const defaultProject = typeof repoRow?.full_name === 'string' && repoRow.full_name.trim()
      ? repoRow.full_name.trim()
      : undefined;
    let allowedEnvironments: Set<string> | undefined;
    if (options.allowedEnvironments !== undefined) {
      allowedEnvironments = new Set(
        options.allowedEnvironments
          .map(name => (typeof name === 'string' ? name.trim().toLowerCase() : ''))
          .filter(Boolean),
      );
    }
    let ephemeralEnvironment: ProjectSecretGrant['ephemeralEnvironment'];
    if (options.ephemeralEnvironment) {
      const envName = options.ephemeralEnvironment.name.trim();
      if (!/^__[A-Za-z0-9_]{1,60}$/.test(envName)) {
        throw new Error('invalid_ephemeral_secret_environment');
      }
      const variables = new Map<string, { name: string; value: string }>();
      for (const [rawVarName, rawVal] of Object.entries(options.ephemeralEnvironment.variables)) {
        if (!SECRET_VAR_NAME_RE.test(rawVarName) || typeof rawVal !== 'string') {
          throw new Error('invalid_ephemeral_secret_variable');
        }
        variables.set(rawVarName.toLowerCase(), { name: rawVarName, value: rawVal });
      }
      ephemeralEnvironment = {
        name: envName,
        nameLower: envName.toLowerCase(),
        variables,
      };
    }
    const grant: ProjectSecretGrant = {
      kind: 'project',
      store: options.store,
      repository: options.repository,
      trusted: options.trusted === true,
      allowedEnvironments,
      allowAdd: options.allowAdd !== false,
      ephemeralEnvironment,
      live: options.live,
      key,
      auditActor: 'task:' + options.task,
      closed: false,
    };
    this.grants.set(key, grant);
    return {
      payload: {
        grant: secret,
        scope: 'project',
        ...(defaultProject ? { default_project: defaultProject } : {}),
      },
      close: () => this.revoke(grant),
    };
  }

  issueAssistant(options: AssistantSecretGrantOptions): {
    payload: SecretGrantPayload;
    projects: AssistantSecretProject[];
    close: () => void;
  } | null {
    let projects: AssistantSecretProject[];
    try {
      projects = options.resolveProjects();
    } catch {
      return null;
    }
    if (!projects.length) return null;

    let defaultProject: string | null = null;
    if (options.defaultProject) {
      const matched = matchProject(projects, options.defaultProject);
      if (matched) defaultProject = matched.full_name;
    } else if (options.repository) {
      const matched = matchProject(projects, options.repository);
      if (matched) defaultProject = matched.full_name;
    } else if (projects.length === 1) {
      defaultProject = projects[0]!.full_name;
    }

    const secret = 'rsec_' + randomBytes(32).toString('base64url');
    const key = digest(secret);
    const grant: AssistantSecretGrant = {
      kind: 'assistant',
      store: options.store,
      actorId: options.actorId,
      defaultProject,
      resolveProjects: options.resolveProjects,
      verify: options.verify,
      live: options.live,
      key,
      auditActor: options.subject,
      closed: false,
    };
    this.grants.set(key, grant);
    return {
      payload: {
        grant: secret,
        scope: 'assistant',
        ...(defaultProject ? { default_project: defaultProject } : {}),
      },
      projects,
      close: () => this.revoke(grant),
    };
  }

  /** Re-checks all active grants immediately, revoking any whose run, project, or permission is gone. */
  reconcile(): void {
    for (const grant of [...this.grants.values()]) {
      if (!this.isLive(grant)) {
        this.revoke(grant);
        continue;
      }
      if (grant.kind === 'project') {
        try {
          const exists = grant.store.directory.project(grant.repository);
          if (!exists) this.revoke(grant);
        } catch {
          this.revoke(grant);
        }
      } else {
        try {
          if (!grant.resolveProjects().length) this.revoke(grant);
        } catch {
          this.revoke(grant);
        }
      }
    }
  }

  private revoke(grant: SecretGrant): void {
    grant.closed = true;
    if (grant.kind === 'project' && grant.ephemeralEnvironment) {
      grant.ephemeralEnvironment.variables.clear();
    }
    if (this.grants.get(grant.key) === grant) this.grants.delete(grant.key);
  }

  private isLive(grant: SecretGrant): boolean {
    if (grant.closed) return false;
    try {
      return grant.live() === true;
    } catch {
      return false;
    }
  }

  private grantOf(req: IncomingMessage): SecretGrant | undefined {
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    if (!auth.startsWith('Bearer ')) return undefined;
    const token = auth.slice(7).trim();
    if (!SECRET_GRANT_RE.test(token)) return undefined;
    return this.grants.get(digest(token));
  }

  private audit(grant: SecretGrant, action: string, resource: string, repositoryId: string | null): void {
    try {
      grant.store.audit(grant.auditActor, action, resource.slice(0, 200), repositoryId);
    } catch {
      // Closed store during shutdown/test teardown.
    }
  }

  private resolveTargetProject(
    grant: SecretGrant,
    selector: unknown,
    allowAllForList: boolean,
  ):
    | { ok: true; mode: 'single'; project: AssistantSecretProject }
    | { ok: true; mode: 'all'; projects: AssistantSecretProject[] }
    | { ok: false; status: number; error: string; detail?: Record<string, unknown> } {
    const wanted = normalizeProjectSelector(selector);
    if (wanted === '') {
      return { ok: false, status: 400, error: 'invalid_project' };
    }

    if (grant.kind === 'project') {
      const repo = grant.store.directory.project(grant.repository);
      if (!repo) {
        this.revoke(grant);
        return { ok: false, status: 403, error: 'secret_project_forbidden' };
      }
      const project: AssistantSecretProject = { id: String(repo.id), full_name: String(repo.full_name) };
      if (wanted !== null && !matchProject([project], wanted)) {
        return { ok: false, status: 403, error: 'secret_project_forbidden' };
      }
      return { ok: true, mode: 'single', project };
    }

    // Assistant grant: re-evaluate live config.write projects on EVERY call.
    let allowed: AssistantSecretProject[];
    try {
      allowed = grant.resolveProjects();
    } catch {
      this.revoke(grant);
      return { ok: false, status: 401, error: 'secret_grant_invalid' };
    }
    if (!allowed.length) {
      this.revoke(grant);
      return { ok: false, status: 403, error: 'secret_project_forbidden' };
    }

    if (wanted !== null) {
      const matched = matchProject(allowed, wanted);
      if (!matched) {
        return { ok: false, status: 403, error: 'secret_project_forbidden' };
      }
      return { ok: true, mode: 'single', project: matched };
    }

    if (grant.defaultProject) {
      const matched = matchProject(allowed, grant.defaultProject);
      if (matched) return { ok: true, mode: 'single', project: matched };
    }

    if (allowed.length === 1) {
      return { ok: true, mode: 'single', project: allowed[0]! };
    }

    if (allowAllForList) {
      return { ok: true, mode: 'all', projects: allowed };
    }

    return {
      ok: false,
      status: 400,
      error: 'project_required',
      detail: { available_projects: allowed.map(p => p.full_name) },
    };
  }

  /** POST /v1/secrets/{list,get,env,add} on the computers' gateway socket. Returns false for other paths. */
  request(req: IncomingMessage, res: ServerResponse): boolean {
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith('/v1/secrets/')) return false;

    const reply = (status: number, value: Record<string, unknown>) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(value));
    };

    const route = /^\/v1\/secrets\/(list|get|env|add)$/.exec(rawUrl)?.[1];
    if (req.method !== 'POST' || !route) {
      req.resume();
      reply(404, { ok: false, error: 'not_found' });
      return true;
    }

    const grant = this.grantOf(req);
    if (!grant || !this.isLive(grant)) {
      if (grant) this.revoke(grant);
      req.resume();
      reply(401, { ok: false, error: 'secret_grant_invalid' });
      return true;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    req.on('data', (chunk: Buffer) => {
      if (overflow) return;
      size += chunk.length;
      if (size > MAX_GATEWAY_SECRET_BODY_BYTES) {
        overflow = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => reply(400, { ok: false, error: 'invalid_request' }));
    req.on('end', async () => {
      if (overflow) {
        reply(413, { ok: false, error: 'payload_too_large' });
        return;
      }
      try { if(grant.kind==='assistant')await grant.verify?.(); }
      catch { this.revoke(grant); reply(401,{ok:false,error:'secret_grant_invalid'}); return; }
      if (!this.isLive(grant)) {
        this.revoke(grant);
        reply(401, { ok: false, error: 'secret_grant_invalid' });
        return;
      }

      let rawBody: Record<string, unknown>;
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        rawBody = text ? object(JSON.parse(text)) : {};
      } catch {
        reply(400, { ok: false, error: 'invalid_json' });
        return;
      }

      try {
        if (route === 'list') {
          fields(rawBody, ['project', 'environment']);
          const envFilter = typeof rawBody.environment === 'string' && rawBody.environment.trim()
            ? rawBody.environment.trim()
            : undefined;
          const resolved = this.resolveTargetProject(grant, rawBody.project, true);
          if (!resolved.ok) {
            reply(resolved.status, { ok: false, error: resolved.error, ...(resolved.detail ? { detail: resolved.detail } : {}) });
            return;
          }
          const trusted = grant.kind === 'assistant' ? true : grant.trusted;
          if (resolved.mode === 'all') {
            const environments = await projectSecretEnvironments(grant.store, resolved.projects.map(project => project.id), { trusted, environment: envFilter });
            const projects = resolved.projects.map(project => ({
              repository_id: project.id,
              project: project.full_name,
              console_path: projectSecretsConsolePath(project.id),
              environments: environments.get(project.id) ?? [],
            }));
            reply(200, { ok: true, scope: grant.kind, projects });
            return;
          }
          const allEnvironments = await listProjectSecretEnvironments(grant.store, resolved.project.id, { trusted, environment: envFilter });
          const environments = grant.kind === 'project' && grant.allowedEnvironments !== undefined
            ? allEnvironments.filter(env => grant.allowedEnvironments!.has(env.name.toLowerCase()))
            : allEnvironments;
          reply(200, {
            ok: true,
            scope: grant.kind,
            repository_id: resolved.project.id,
            project: resolved.project.full_name,
            console_path: projectSecretsConsolePath(resolved.project.id),
            environments,
          });
          return;
        }

        if (route === 'get') {
          fields(rawBody, ['project', 'environment', 'variable']);
          const resolved = this.resolveTargetProject(grant, rawBody.project, false);
          if (!resolved.ok) {
            reply(resolved.status, { ok: false, error: resolved.error, ...(resolved.detail ? { detail: resolved.detail } : {}) });
            return;
          }
          if (resolved.mode !== 'single') {
            reply(400, { ok: false, error: 'project_required' });
            return;
          }
          if (
            grant.kind === 'project'
            && grant.ephemeralEnvironment
            && typeof rawBody.environment === 'string'
            && rawBody.environment.trim().toLowerCase() === grant.ephemeralEnvironment.nameLower
          ) {
            const varName = validateSecretVariableName(rawBody.variable, 'variable');
            const hit = grant.ephemeralEnvironment.variables.get(varName.toLowerCase());
            if (!hit) {
              reply(404, { ok: false, error: 'secret_var_not_found' });
              return;
            }
            this.audit(grant, 'project_secret.read', `${grant.ephemeralEnvironment.name}/${hit.name}`, resolved.project.id);
            reply(200, {
              ok: true,
              repository_id: resolved.project.id,
              project: resolved.project.full_name,
              environment: grant.ephemeralEnvironment.name,
              variable: hit.name,
              is_secret: true,
              value: hit.value,
            });
            return;
          }
          if (grant.kind === 'project' && grant.allowedEnvironments !== undefined) {
            const envName = validateSecretEnvironmentName(rawBody.environment, 'environment');
            if (!grant.allowedEnvironments.has(envName.toLowerCase())) {
              this.audit(grant, 'project_secret.get.denied', envName, resolved.project.id);
              reply(403, { ok: false, error: 'secret_environment_forbidden', field: 'environment' });
              return;
            }
          }
          const trusted = grant.kind === 'assistant' ? true : grant.trusted;
          const found = await resolveProjectSecretValue(grant.store, resolved.project.id, rawBody.environment, rawBody.variable, { trusted });
          this.audit(grant, 'project_secret.read', `${found.environment}/${found.variable}`, found.repository_id);
          reply(200, {
            ok: true,
            repository_id: found.repository_id,
            project: resolved.project.full_name,
            environment: found.environment,
            variable: found.variable,
            is_secret: found.is_secret,
            value: found.value,
          });
          return;
        }

        if (route === 'env') {
          fields(rawBody, ['project', 'environment', 'only']);
          const resolved = this.resolveTargetProject(grant, rawBody.project, false);
          if (!resolved.ok) {
            reply(resolved.status, { ok: false, error: resolved.error, ...(resolved.detail ? { detail: resolved.detail } : {}) });
            return;
          }
          if (resolved.mode !== 'single') {
            reply(400, { ok: false, error: 'project_required' });
            return;
          }
          if (
            grant.kind === 'project'
            && grant.ephemeralEnvironment
            && typeof rawBody.environment === 'string'
            && rawBody.environment.trim().toLowerCase() === grant.ephemeralEnvironment.nameLower
          ) {
            let filter: Set<string> | null = null;
            if (rawBody.only !== undefined) {
              if (!Array.isArray(rawBody.only) || rawBody.only.length > 100) {
                reply(400, { ok: false, error: 'invalid_field', field: 'only' });
                return;
              }
              filter = new Set(rawBody.only.map((item, idx) => validateSecretVariableName(item, `only[${idx}]`).toLowerCase()));
            }
            const variables: Record<string, string> = {};
            const secretNames: string[] = [];
            for (const [lower, item] of grant.ephemeralEnvironment.variables.entries()) {
              if (filter && !filter.has(lower)) continue;
              variables[item.name] = item.value;
              secretNames.push(item.name);
            }
            if (filter) {
              for (const wanted of filter) {
                if (!grant.ephemeralEnvironment.variables.has(wanted)) {
                  reply(404, { ok: false, error: 'secret_var_not_found' });
                  return;
                }
              }
            }
            this.audit(grant, 'project_secret.env', grant.ephemeralEnvironment.name, resolved.project.id);
            reply(200, {
              ok: true,
              repository_id: resolved.project.id,
              project: resolved.project.full_name,
              environment: grant.ephemeralEnvironment.name,
              variables,
              secret_names: secretNames,
              pending: [],
              console_path: projectSecretsConsolePath(resolved.project.id),
            });
            return;
          }
          if (grant.kind === 'project' && grant.allowedEnvironments !== undefined) {
            const envName = validateSecretEnvironmentName(rawBody.environment, 'environment');
            if (!grant.allowedEnvironments.has(envName.toLowerCase())) {
              this.audit(grant, 'project_secret.env.denied', envName, resolved.project.id);
              reply(403, { ok: false, error: 'secret_environment_forbidden', field: 'environment' });
              return;
            }
          }
          const trusted = grant.kind === 'assistant' ? true : grant.trusted;
          const envData = await resolveProjectSecretEnv(grant.store, resolved.project.id, rawBody.environment, {
            trusted,
            only: rawBody.only,
          });
          this.audit(grant, 'project_secret.env', envData.environment, envData.repository_id);
          reply(200, {
            ok: true,
            repository_id: envData.repository_id,
            project: resolved.project.full_name,
            environment: envData.environment,
            variables: envData.variables,
            secret_names: envData.secret_names,
            pending: envData.pending,
            console_path: envData.console_path,
          });
          return;
        }

        // route === 'add'
        fields(rawBody, ['project', 'environment', 'description', 'variables']);
        if (grant.kind === 'project' && !grant.allowAdd) {
          this.audit(grant, 'project_secret.add.denied', String(rawBody.environment ?? 'unknown'), grant.repository);
          reply(403, { ok: false, error: 'secret_write_forbidden' });
          return;
        }
        if (grant.kind === 'project' && !grant.trusted) {
          this.audit(grant, 'project_secret.add.denied', String(rawBody.environment ?? 'unknown'), grant.repository);
          reply(403, { ok: false, error: 'secret_untrusted_denied' });
          return;
        }
        const resolved = this.resolveTargetProject(grant, rawBody.project, false);
        if (!resolved.ok) {
          reply(resolved.status, { ok: false, error: resolved.error, ...(resolved.detail ? { detail: resolved.detail } : {}) });
          return;
        }
        if (resolved.mode !== 'single') {
          reply(400, { ok: false, error: 'project_required' });
          return;
        }
        const { project: _project, ...addBody } = rawBody;
        const actorLabel = grant.kind === 'assistant' ? grant.actorId : grant.auditActor;
        const result = await addProjectSecretVariables(grant.store, resolved.project.id, addBody, actorLabel);
        reply(200, {
          ok: true,
          repository_id: resolved.project.id,
          project: resolved.project.full_name,
          ...result,
        });
      } catch (err) {
        if (err instanceof HttpError) {
          if (err.code === 'secret_untrusted_denied') {
            const repoId = grant.kind === 'project' ? grant.repository : null;
            this.audit(grant, `project_secret.${route}.denied`, String(rawBody.environment ?? 'unknown'), repoId);
          }
          reply(err.status, {
            ok: false,
            error: err.code,
            ...(err.field ? { field: err.field } : {}),
            ...(err.detail ? { detail: err.detail } : {}),
          });
          return;
        }
        reply(500, { ok: false, error: 'secret_service_error' });
      }
    });
    return true;
  }
}

export const secretAccess = new SecretAccess();

/** English runtime guidance for project tasks using project environments/secrets and `bot-secret`. */
export function projectSecretsInstructions(options: {
  repositoryId: string;
  trustedCheckout: boolean;
  hasTools: boolean;
}): string {
  const consolePath = projectSecretsConsolePath(options.repositoryId);
  const toolsPart = options.hasTools
    ? (options.trustedCheckout
      ? ` Use \`list_project_secrets\` to inspect available environments and variable metadata (plain values included; secret values are never returned) and \`add_project_secrets\` to create a new environment or register variables (omit \`value\` to create a pending placeholder for a human to fill in at ${consolePath}; already-filled variables are never overwritten).`
      : ' Use `list_project_secrets` to inspect environments explicitly marked `allow_untrusted_pr` (creating or modifying environments/variables is disabled on untrusted checkouts).')
    : '';
  const addCliPart = options.trustedCheckout
    ? ` Create environments or register pending placeholders with \`bot-secret add <env> [VAR ...] --secret|--plain [--value <val>|--value-stdin]\` (omitting value leaves a pending entry for a human at ${consolePath}; never overwrites filled variables).`
    : ' Creating environments or variables is denied on untrusted checkouts, and environments without `allow_untrusted_pr` are unavailable.';
  return `Project environments and secrets are managed on the control plane (${consolePath}) and are never stored on container disk.${toolsPart} Inside the project computer, use \`bot-secret\` to access authorized variables in memory: \`bot-secret list [--json]\`, \`bot-secret run <env> [--only VAR1,VAR2] -- <command...>\` (preferred: injects variables directly into the child process environment), and \`bot-secret get <env> <var>\`.${addCliPart} Security rules: NEVER print, echo, log, write to files, commit, or quote any secret value in stdout/stderr, comments, issues, PRs, or reports; if a required secret is missing or pending, register its name without a value (when on a trusted checkout) and ask a project administrator to fill it in at ${consolePath} instead of pasting secrets in GitHub issues or comments.`;
}

/** English runtime guidance for a project administrator's management assistant. */
export function assistantSecretsInstructions(
  projects: readonly AssistantSecretProject[],
  options: { computerOffered?: boolean } = {},
): string {
  if (!projects.length) return '';
  const cliPart = options.computerOffered
    ? ' On your assistant computer, you can also use `bot-secret list [--project <owner/repo>] [--json]`, `bot-secret run <env> [--project <owner/repo>] [--only VAR1,VAR2] -- <command...>`, `bot-secret get <env> <var> [--project <owner/repo>]`, and `bot-secret add <env> [VAR ...] [--project <owner/repo>] --secret|--plain [--value <val>|--value-stdin]` (prefer `bot-secret run` so secrets stay in child process memory).'
    : '';
  return ` Project environments & secrets: for projects where the current user holds project-administrator config permission (${projects.slice(0, 20).map(p => p.full_name).join(', ')}${projects.length > 20 ? `, +${projects.length - 20} more` : ''}), use management_query \`list_project_secrets\` to inspect environments/variables (plain values included; secret values are never returned) and management_command \`project_secrets.add\` to create environments or register variables (omit \`value\` to create pending placeholders; never overwrites filled variables).${cliPart} NEVER ask the human to paste secret values in chat, and NEVER print, echo, log, or quote any secret value—when a secret value is needed from the human, register the variable name without a value and give them the console page link \`#/projects/<project_id>/secrets\` to fill it in securely.`;
}
