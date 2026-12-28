import { personalJobTool } from './personal-jobs.js';
import type { Store } from '../storage/database.js';
import { fail, HttpError, object, randomId, type Json } from '../core/security.js';
import { effectiveRepositories } from '../identity/authorization.js';
import { defaultLimits } from '../schedules/types.js';
import type { ManagementService } from '../management/service.js';
import { validate } from '../management/catalog.js';
import { sameRepositoryName } from '../management/repository-name.js';
import { registeredNames } from '../projects/registry.js';
import {
  AGENT_TOOL_CATALOG,
  AGENT_TOOL_MAP,
  type AgentToolCategory,
  type AgentToolDefinition,
} from './catalog.js';
import type { AuthenticatedAgentToken } from './tokens.js';
import { PersonalAgentEventsService } from './events-service.js';
import {
  decodeMediaBase64,
  prepareMediaUpload,
  storeMediaUpload,
  type MediaUploadPreflight,
} from './media.js';

export interface ToolCallOptions {
  idempotencyKey?: string;
}

export class AgentApiService {
  readonly personalEvents: PersonalAgentEventsService;

  constructor(
    readonly store: Store,
    readonly management: ManagementService,
    personalEvents?: PersonalAgentEventsService,
  ) {
    this.personalEvents = personalEvents ?? new PersonalAgentEventsService(store, {
      githubUrl: management.githubUrl,
    });
  }

  permittedTools(auth: AuthenticatedAgentToken, category?: AgentToolCategory): AgentToolDefinition[] {
    const scopeSet = new Set(auth.token.scopes);
    return AGENT_TOOL_CATALOG.filter(
      tool =>
        (tool.scope === null || scopeSet.has(tool.scope))
        && (!category || tool.category === category),
    );
  }

  accessibleProjects(auth: AuthenticatedAgentToken): { id: string; full_name: string }[] {
    const allIds = effectiveRepositories(this.store, auth.actor);
    const allowedSet = auth.token.project_ids ? new Set(auth.token.project_ids) : null;
    const filteredIds = allowedSet ? allIds.filter(id => allowedSet.has(id)) : allIds;
    return registeredNames(this.store, filteredIds);
  }

  /**
   * Resolves a project selector given as either numeric repository ID or `owner/repo` name,
   * strictly enforcing both the token's `project_ids` allowlist and the owner's live grants.
   */
  resolveProjectId(auth: AuthenticatedAgentToken, rawSelector: unknown): string {
    if (typeof rawSelector !== 'string' || !rawSelector.trim()) {
      return fail(400, 'project_required', 'project');
    }
    const selector = rawSelector.trim();
    const accessible = this.accessibleProjects(auth);
    const matched = accessible.find(
      item => item.id === selector || sameRepositoryName(item.full_name, selector),
    );
    if (matched) return matched.id;

    // Distinguish explicit token restriction vs missing/unauthorized repository without leaking inaccessible names.
    if (auth.token.project_ids) {
      const ownerAll = effectiveRepositories(this.store, auth.actor);
      if (ownerAll.includes(selector)) return fail(403, 'token_project_forbidden', 'project');
      const byName = registeredNames(this.store, ownerAll);
      if (byName.some(row => sameRepositoryName(String(row.full_name), selector))) {
        return fail(403, 'token_project_forbidden', 'project');
      }
    }
    return fail(404, 'repository_not_found', 'project');
  }

  private async submitCommand(
    auth: AuthenticatedAgentToken,
    operation: string,
    target: { project_id: string; task_id?: string },
    args: Json,
    options: { expectedRevision?: string; idempotencyKey?: string },
  ): Promise<Json> {
    const expectedRevision = options.expectedRevision || await this.management.revision(target);
    const idempotencyKey = options.idempotencyKey || `agent:${auth.token.id}:${randomId()}`;
    const receipt = await this.management.submit(auth.actor, {
      operation,
      target,
      arguments: args,
      expected_revision: expectedRevision,
      idempotency_key: idempotencyKey,
      source_conversation: `agent-token:${auth.token.id}`,
      source_message: auth.actor.request_id,
    });
    if (receipt.state !== 'succeeded') {
      const result = (receipt.result && typeof receipt.result === 'object' ? receipt.result : {}) as Json;
      const status = Number(result.http_status ?? 409);
      const code = typeof result.error === 'string' && result.error ? result.error : 'management_command_failed';
      const field = typeof result.field === 'string' ? result.field : undefined;
      const detail = result.detail !== undefined ? (result.detail as Json) : undefined;
      throw Object.assign(new HttpError(status, code), {
        ...(field ? { field } : {}),
        ...(detail !== undefined ? { detail } : {}),
      });
    }
    const nextRevision = await this.management.revision(target);
    const payload = receipt.result && typeof receipt.result === 'object' && !Array.isArray(receipt.result)
      ? (receipt.result as Json)
      : { value: receipt.result ?? null };
    return {
      ...payload,
      revision: nextRevision,
      command_id: receipt.id,
    };
  }

  private filterMultiProjectResult<T extends Record<string, unknown>>(
    auth: AuthenticatedAgentToken,
    items: T[],
    getRepoId: (item: T) => string | undefined,
  ): T[] {
    if (!auth.token.project_ids) return items;
    const allowed = new Set(auth.token.project_ids);
    return items.filter(item => {
      const id = getRepoId(item);
      return id ? allowed.has(id) : false;
    });
  }

  async prepareMediaUpload(auth: AuthenticatedAgentToken, rawProject: unknown): Promise<MediaUploadPreflight> {
    const projectId = this.resolveProjectId(auth, rawProject);
    return prepareMediaUpload(this.store, auth, projectId);
  }

  async storeMediaUpload(
    auth: AuthenticatedAgentToken,
    preflight: MediaUploadPreflight,
    bytes: Buffer,
  ): Promise<Json> {
    return storeMediaUpload(this.store, auth, preflight, bytes);
  }

  async callTool(
    auth: AuthenticatedAgentToken,
    toolName: string,
    rawArgs: unknown,
    options: ToolCallOptions = {},
  ): Promise<Json> {
    const tool = AGENT_TOOL_MAP.get(toolName);
    if (!tool) return fail(404, 'agent_tool_not_found', 'tool');
    if (tool.scope !== null && !auth.token.scopes.includes(tool.scope)) {
      return fail(403, 'token_scope_forbidden', 'scopes', {
        required_scope: tool.scope,
        granted_scopes: auth.token.scopes,
      });
    }

    const args = rawArgs === undefined || rawArgs === null ? {} : object(rawArgs);
    validate(tool.input_schema, args);

    const idempotencyKey =
      (typeof args.idempotency_key === 'string' && args.idempotency_key)
      || options.idempotencyKey
      || undefined;

    switch (tool.name) {
      case 'whoami': {
        const projects = this.accessibleProjects(auth);
        return {
          user: auth.user,
          token: {
            id: auth.token.id,
            name: auth.token.name,
            prefix: auth.token.token_prefix,
            scopes: auth.token.scopes,
            project_ids: auth.token.project_ids,
            expires_at: auth.token.expires_at,
            last_used_at: auth.token.last_used_at,
          },
          projects,
          enabled_tools: this.permittedTools(auth).map(item => item.name),
        };
      }

      case 'projects_list': {
        const offset = typeof args.offset === 'number' ? args.offset : 0;
        const limit = typeof args.limit === 'number' ? args.limit : 50;
        if (auth.token.project_ids) {
          const allowed = this.accessibleProjects(auth);
          const slice = allowed.slice(offset, offset + limit);
          const detailed = await Promise.all(
            slice.map(async item => {
              const res = await this.management.query(auth.actor, {
                operation: 'list_projects',
                target: { project_id: item.id },
                arguments: { offset: 0, limit: 1 },
              });
              const rows = Array.isArray(res.projects) ? (res.projects as Json[]) : [];
              return rows[0] ?? { id: item.id, full_name: item.full_name };
            }),
          );
          return {
            projects: detailed,
            total: allowed.length,
            next_offset: offset + limit < allowed.length ? offset + limit : null,
          };
        }
        return this.management.query(auth.actor, {
          operation: 'list_projects',
          target: {},
          arguments: { offset, limit },
        });
      }

      case 'project_get_config': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'get_effective_config',
          target: { project_id: projectId },
          arguments: {},
        });
      }

      case 'tasks_list': {
        const offset = typeof args.offset === 'number' ? args.offset : 0;
        const limit = typeof args.limit === 'number' ? args.limit : 20;
        if (args.project !== undefined) {
          const projectId = this.resolveProjectId(auth, args.project);
          return this.management.query(auth.actor, {
            operation: 'list_tasks',
            target: { project_id: projectId },
            arguments: { offset, limit },
          });
        }
        if (auth.token.project_ids) {
          const allowed = this.accessibleProjects(auth).map(p => p.id);
          if (!allowed.length) return { tasks: [], next_offset: null };
          // Tasks live in PostgreSQL.
          const rows = [...await this.store.pg.sql`SELECT id, repository_id FROM tasks WHERE repository_id = ANY(${allowed}::text[])
            ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT ${limit + 1} OFFSET ${offset}`];
          const more = rows.length > limit;
          rows.splice(limit);
          const tasks = await Promise.all(
            rows.map(row =>
              this.management.query(auth.actor, {
                operation: 'get_task',
                target: { project_id: String(row.repository_id), task_id: String(row.id) },
                arguments: {},
              }),
            ),
          );
          return { tasks, next_offset: more ? offset + limit : null };
        }
        return this.management.query(auth.actor, {
          operation: 'list_tasks',
          target: {},
          arguments: { offset, limit },
        });
      }

      case 'personal_jobs_list':
      case 'personal_job_update':
        return personalJobTool(this.store, auth, this.resolveProjectId(auth, args.project), tool.name, args);

      case 'task_get': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'get_task',
          target: { project_id: projectId, task_id: String(args.task_id) },
          arguments: {
            ...(args.section !== undefined ? { section: args.section } : {}),
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          },
        });
      }

      case 'task_create': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'task.create', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'task_control': {
        const projectId = this.resolveProjectId(auth, args.project);
        const taskId = String(args.task_id);
        const action = String(args.action);
        const expectedRevision = typeof args.expected_revision === 'string' ? args.expected_revision : undefined;
        let cmdArgs: Json = {};
        if (action === 'priority') {
          cmdArgs = { priority: args.priority, reason: args.reason };
        } else if (action === 'instructions') {
          cmdArgs = { instruction: args.instruction };
        } else if (action === 'contract') {
          cmdArgs = { contract: args.contract };
        } else if (action === 'relate') {
          cmdArgs = {
            task_id: args.related_task_id,
            key: args.key,
            relationship: args.relationship,
            reason: args.reason,
            evidence: args.evidence,
          };
        }
        return this.submitCommand(
          auth,
          `task.${action}`,
          { project_id: projectId, task_id: taskId },
          cmdArgs,
          { expectedRevision, idempotencyKey },
        );
      }

      case 'media_upload': {
        const projectId = this.resolveProjectId(auth, args.project);
        const preflight = await prepareMediaUpload(this.store, auth, projectId);
        const bytes = decodeMediaBase64(args.content_base64);
        return this.storeMediaUpload(auth, preflight, bytes);
      }

      case 'board_get_config': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'get_board_config',
          target: { project_id: projectId },
          arguments: {},
        });
      }

      case 'board_update_settings': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, expected_revision: rev, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(
          auth,
          'board.settings.update',
          { project_id: projectId },
          cmdArgs,
          { expectedRevision: typeof rev === 'string' ? rev : undefined, idempotencyKey },
        );
      }

      case 'board_scripts_list': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'list_board_scripts',
          target: { project_id: projectId },
          arguments: {},
        });
      }

      case 'board_script_read': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'read_board_script',
          target: { project_id: projectId },
          arguments: { path: args.path },
        });
      }

      case 'board_script_save': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'board.script.save', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'board_script_delete': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'board.script.delete', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'board_data_list': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'list_board_data',
          target: { project_id: projectId },
          arguments: {
            ...(args.prefix !== undefined ? { prefix: args.prefix } : {}),
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          },
        });
      }

      case 'board_data_read': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'read_board_data',
          target: { project_id: projectId },
          arguments: { path: args.path },
        });
      }

      case 'board_data_save': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'board.data.save', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'board_data_delete': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'board.data.delete', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'board_oidc_rules_list': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'list_board_oidc_rules',
          target: { project_id: projectId },
          arguments: {},
        });
      }

      case 'board_oidc_rule_save': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, expected_revision: rev, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(
          auth,
          'board.oidc_rule.save',
          { project_id: projectId },
          cmdArgs,
          { expectedRevision: typeof rev === 'string' ? rev : undefined, idempotencyKey },
        );
      }

      case 'board_oidc_rule_delete': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'board.oidc_rule.delete', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'board_oidc_uploads_list': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'list_board_oidc_uploads',
          target: { project_id: projectId },
          arguments: {
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          },
        });
      }

      case 'board_task_data_rules_list': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'list_board_task_data_rules',
          target: { project_id: projectId },
          arguments: {},
        });
      }

      case 'board_task_data_rule_save': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, expected_revision: rev, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(
          auth,
          'board.task_data_rule.save',
          { project_id: projectId },
          cmdArgs,
          { expectedRevision: typeof rev === 'string' ? rev : undefined, idempotencyKey },
        );
      }

      case 'board_task_data_rule_delete': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'board.task_data_rule.delete', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'board_task_data_writes_list': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'list_board_task_data_writes',
          target: { project_id: projectId },
          arguments: {
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          },
        });
      }

      case 'board_extensions_list': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'list_board_extensions',
          target: { project_id: projectId },
          arguments: {},
        });
      }

      case 'board_extension_get': {
        const projectId = this.resolveProjectId(auth, args.project);
        const detail = await this.management.query(auth.actor, {
          operation: 'get_board_extension',
          target: { project_id: projectId },
          arguments: { slug: args.slug },
        });
        const runs = await this.management.query(auth.actor, {
          operation: 'list_board_extension_runs',
          target: { project_id: projectId },
          arguments: { slug: args.slug, limit: typeof args.limit === 'number' ? args.limit : 10 },
        });
        return { ...detail, runs: runs.runs ?? [] };
      }

      case 'board_extension_save': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, expected_revision: rev, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(
          auth,
          'board.extension.save',
          { project_id: projectId },
          cmdArgs,
          { expectedRevision: typeof rev === 'string' ? rev : undefined, idempotencyKey },
        );
      }

      case 'board_extension_run': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'board.extension.run', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'board_extension_delete': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'board.extension.delete', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'knowledge_search': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'search_knowledge',
          target: { project_id: projectId },
          arguments: {
            ...(args.query !== undefined ? { query: args.query } : {}),
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          },
        });
      }

      case 'knowledge_read': {
        const projectId = this.resolveProjectId(auth, args.project);
        const operation = args.versions === true ? 'knowledge_versions' : 'read_knowledge';
        return this.management.query(auth.actor, {
          operation,
          target: { project_id: projectId },
          arguments: {
            id: args.id,
            ...(args.revision !== undefined ? { revision: args.revision } : {}),
          },
        });
      }

      case 'knowledge_revise': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'knowledge.revise', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'overview_get': {
        const projectId = this.resolveProjectId(auth, args.project);
        const view = typeof args.view === 'string' ? args.view : 'overview';
        const opMap: Record<string, string> = {
          overview: 'get_repo_overview',
          goals: 'list_repo_goals',
          goal: 'get_repo_goal',
          run: 'get_caretaking_run',
        };
        const operation = opMap[view] ?? 'get_repo_overview';
        const qArgs: Json = {};
        if (args.goal_id !== undefined) qArgs.goal_id = args.goal_id;
        if (args.run_id !== undefined) qArgs.run_id = args.run_id;
        if (args.status !== undefined) qArgs.status = args.status;
        if (args.kind !== undefined) qArgs.kind = args.kind;
        return this.management.query(auth.actor, {
          operation,
          target: { project_id: projectId },
          arguments: qArgs,
        });
      }

      case 'overview_goal_save': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'overview.goal_save', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'overview_goal_link': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'overview.goal_link', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'overview_goal_status': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'overview.goal_status', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'overview_finding_state': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'overview.finding_state', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'overview_evaluate_now': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'overview.evaluate_now', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'project_update': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, expected_revision: rev, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(
          auth,
          'project.update',
          { project_id: projectId },
          cmdArgs,
          { expectedRevision: typeof rev === 'string' ? rev : undefined, idempotencyKey },
        );
      }

      case 'manager_update': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, project_revision: rev, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(
          auth,
          'manager.update',
          { project_id: projectId },
          cmdArgs,
          { expectedRevision: typeof rev === 'string' ? rev : undefined, idempotencyKey },
        );
      }

      case 'skills_list': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'list_skills',
          target: { project_id: projectId },
          arguments: {
            ...(args.origin !== undefined ? { origin: args.origin } : {}),
            ...(args.query !== undefined ? { query: args.query } : {}),
            ...(args.include_builtin !== undefined ? { include_builtin: args.include_builtin } : {}),
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          },
        });
      }

      case 'skill_get': {
        const projectId = this.resolveProjectId(auth, args.project);
        const operation = args.list_versions === true ? 'list_skill_versions' : 'get_skill';
        return this.management.query(auth.actor, {
          operation,
          target: { project_id: projectId },
          arguments: {
            id: args.id,
            ...(args.version !== undefined ? { version: args.version } : {}),
            ...(args.include_content !== undefined ? { include_content: args.include_content } : {}),
          },
        });
      }

      case 'skill_save': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'skill.save', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'skill_import': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'skill.import', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'skill_delete': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'skill.delete', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'secrets_list': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'list_project_secrets',
          target: { project_id: projectId },
          arguments: {
            ...(args.environment !== undefined ? { environment: args.environment } : {}),
          },
        });
      }

      case 'secrets_add': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'project_secrets.add', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'environment_get': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.management.query(auth.actor, {
          operation: 'get_environment',
          target: { project_id: projectId },
          arguments: {},
        });
      }

      case 'environment_configure': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, expected_revision: rev, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(
          auth,
          'environment.configure',
          { project_id: projectId },
          cmdArgs,
          { expectedRevision: typeof rev === 'string' ? rev : undefined, idempotencyKey },
        );
      }

      case 'environment_lifecycle': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(auth, 'environment.lifecycle', { project_id: projectId }, cmdArgs, { idempotencyKey });
      }

      case 'schedules_list': {
        const projectId = this.resolveProjectId(auth, args.project);
        const view = typeof args.view === 'string' ? args.view : 'schedules';
        const opMap: Record<string, string> = {
          schedules: 'list_schedules',
          subscriptions: 'list_subscriptions',
          occurrences: 'list_occurrences',
          deliveries: 'list_notification_deliveries',
          destinations: 'list_schedule_destinations',
          audit: 'list_schedule_audit',
        };
        return this.management.query(auth.actor, {
          operation: opMap[view] ?? 'list_schedules',
          target: { project_id: projectId },
          arguments: {
            ...(args.schedule_id !== undefined ? { schedule_id: args.schedule_id } : {}),
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          },
        });
      }

      case 'schedule_control': {
        const projectId = this.resolveProjectId(auth, args.project);
        const kind = String(args.target_kind);
        const action = String(args.action);
        if (kind === 'subscription' && action === 'run-now') {
          fail(400, 'invalid_management_arguments', 'action');
        }
        return this.submitCommand(
          auth,
          `${kind}.${action}`,
          { project_id: projectId },
          { id: args.id, revision: args.revision },
          { idempotencyKey },
        );
      }

      case 'schedule_save': {
        const projectId = this.resolveProjectId(auth, args.project);
        const isUpdate = typeof args.id === 'string' && args.id.trim().length > 0;
        const operation = isUpdate ? 'schedule.update' : 'schedule.register';
        const rawPlan = args.plan && typeof args.plan === 'object' && !Array.isArray(args.plan)
          ? (args.plan as Record<string, any>)
          : {};
        const kind = rawPlan.kind === 'personal' ? 'personal' : 'project';
        const plan = {
          actor_id: kind === 'personal' ? 'self' : 'auto',
          owner_id: 'self',
          maintainer_id: 'self',
          parameters: {},
          start_at: Date.now(),
          enabled: true,
          misfire: 'skip',
          grace_ms: 60_000,
          ...rawPlan,
          limits: {
            ...defaultLimits,
            ...(rawPlan.limits && typeof rawPlan.limits === 'object' ? rawPlan.limits : {}),
          },
        };
        const cmdArgs = isUpdate
          ? { id: args.id, revision: args.revision, plan }
          : { plan };
        return this.submitCommand(
          auth,
          operation,
          { project_id: projectId },
          cmdArgs,
          { expectedRevision: typeof args.expected_revision === 'string' ? args.expected_revision : undefined, idempotencyKey },
        );
      }

      case 'automation_script_sdk_describe': {
        return this.management.query(auth.actor, {
          operation: 'describe_automation_script_sdk',
          target: { project_id: 'platform' },
          arguments: {
            ...(typeof args.include_templates === 'boolean' ? { include_templates: args.include_templates } : {}),
          },
        });
      }

      case 'event_trigger_list': {
        const projectId = this.resolveProjectId(auth, args.project);
        const view = typeof args.view === 'string' ? args.view : 'triggers';
        const op = view === 'runs'
          ? 'list_event_trigger_runs'
          : view === 'script_revisions'
            ? 'list_event_trigger_script_revisions'
            : 'list_event_triggers';
        return this.management.query(auth.actor, {
          operation: op,
          target: { project_id: projectId },
          arguments: {
            ...(args.trigger_id !== undefined ? { trigger_id: args.trigger_id } : {}),
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          },
        });
      }

      case 'event_trigger_save': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, expected_revision: rev, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(
          auth,
          'event_trigger.save',
          { project_id: projectId },
          cmdArgs,
          { expectedRevision: typeof rev === 'string' ? rev : undefined, idempotencyKey },
        );
      }

      case 'event_trigger_control': {
        const projectId = this.resolveProjectId(auth, args.project);
        const action = String(args.action);
        if (!['pause', 'resume', 'delete', 'rollback_script', 'apply_script_proposal'].includes(action)) {
          fail(400, 'invalid_management_arguments', 'action');
        }
        return this.submitCommand(
          auth,
          `event_trigger.${action}`,
          { project_id: projectId },
          {
            id: args.id,
            ...(args.revision !== undefined ? { revision: args.revision } : {}),
            ...(args.target_script_revision !== undefined ? { target_script_revision: args.target_script_revision } : {}),
            ...(args.revision_id !== undefined ? { revision_id: args.revision_id } : {}),
            ...(args.reason !== undefined ? { reason: args.reason } : {}),
          },
          { expectedRevision: typeof args.expected_revision === 'string' ? args.expected_revision : undefined, idempotencyKey },
        );
      }

      case 'automation_rules_list': {
        const projectId = this.resolveProjectId(auth, args.project);
        const view = typeof args.view === 'string' ? args.view : 'rules';
        const op = view === 'runs' ? 'list_automation_runs' : 'list_automation_rules';
        return this.management.query(auth.actor, {
          operation: op,
          target: { project_id: projectId },
          arguments: {
            ...(args.rule_id !== undefined ? { rule_id: args.rule_id } : {}),
            ...(args.event_type !== undefined ? { event_type: args.event_type } : {}),
            ...(args.rule_origin !== undefined ? { rule_origin: args.rule_origin } : {}),
            ...(args.action_mode !== undefined ? { action_mode: args.action_mode } : {}),
            ...(args.source_kind !== undefined ? { source_kind: args.source_kind } : {}),
            ...(args.outcome_category !== undefined ? { outcome_category: args.outcome_category } : {}),
            ...(args.status !== undefined ? { status: args.status } : {}),
            ...(args.from_ms !== undefined ? { from_ms: args.from_ms } : {}),
            ...(args.until_ms !== undefined ? { until_ms: args.until_ms } : {}),
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          },
        });
      }

      case 'automation_rule_save': {
        const projectId = this.resolveProjectId(auth, args.project);
        const { project: _p, expected_revision: rev, idempotency_key: _k, ...cmdArgs } = args;
        return this.submitCommand(
          auth,
          'automation_rule.save',
          { project_id: projectId },
          cmdArgs,
          { expectedRevision: typeof rev === 'string' ? rev : undefined, idempotencyKey },
        );
      }

      case 'automation_rule_reorder': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.submitCommand(
          auth,
          'automation_rule.reorder',
          { project_id: projectId },
          { priorities: args.priorities },
          { expectedRevision: typeof args.expected_revision === 'string' ? args.expected_revision : undefined, idempotencyKey },
        );
      }

      case 'rule_suggestions_list': {
        const projectId = this.resolveProjectId(auth, args.project);
        if (typeof args.id === 'string' && args.id.trim()) {
          return this.management.query(auth.actor, {
            operation: 'get_rule_suggestion',
            target: { project_id: projectId },
            arguments: { id: args.id.trim() },
          });
        }
        return this.management.query(auth.actor, {
          operation: 'list_rule_suggestions',
          target: { project_id: projectId },
          arguments: {
            ...(args.status !== undefined ? { status: args.status } : {}),
            ...(args.event_type !== undefined ? { event_type: args.event_type } : {}),
            ...(args.refresh !== undefined ? { refresh: args.refresh } : {}),
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          },
        });
      }

      case 'rule_suggestion_adopt': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.submitCommand(
          auth,
          'rule_suggestion.adopt',
          { project_id: projectId },
          {
            id: args.id,
            ...(args.overrides !== undefined ? { overrides: args.overrides } : {}),
          },
          { expectedRevision: typeof args.expected_revision === 'string' ? args.expected_revision : undefined, idempotencyKey },
        );
      }

      case 'rule_suggestion_dismiss': {
        const projectId = this.resolveProjectId(auth, args.project);
        return this.submitCommand(
          auth,
          'rule_suggestion.dismiss',
          { project_id: projectId },
          {
            id: args.id,
            ...(args.reason !== undefined ? { reason: args.reason } : {}),
          },
          { expectedRevision: typeof args.expected_revision === 'string' ? args.expected_revision : undefined, idempotencyKey },
        );
      }

      case 'events_subscriptions_list':
        return this.personalEvents.listSubscriptions(auth, args);

      case 'events_subscription_save':
        return this.personalEvents.saveSubscription(auth, args);

      case 'events_subscription_delete':
        return this.personalEvents.deleteSubscription(auth, args);

      case 'events_subscription_dry_run':
        return this.personalEvents.dryRunSubscription(auth, args);

      case 'events_inbox':
        return (await this.personalEvents.readInbox(auth, args)) as unknown as Json;

      case 'events_ack':
        return (await this.personalEvents.ackCursor(auth, args)) as unknown as Json;

      case 'usage_get': {
        const offset = typeof args.offset === 'number' ? args.offset : 0;
        const limit = typeof args.limit === 'number' ? args.limit : 20;
        if (args.project !== undefined) {
          const projectId = this.resolveProjectId(auth, args.project);
          return this.management.query(auth.actor, {
            operation: 'get_usage',
            target: { project_id: projectId },
            arguments: { offset, limit },
          });
        }
        const res = await this.management.query(auth.actor, {
          operation: 'get_usage',
          target: {},
          arguments: { offset, limit },
        });
        if (auth.token.project_ids && Array.isArray(res.usage)) {
          return {
            ...res,
            usage: this.filterMultiProjectResult(auth, res.usage as Record<string, unknown>[], item =>
              typeof item.repository_id === 'string' ? item.repository_id : undefined,
            ),
          };
        }
        return res;
      }

      case 'audit_list': {
        const offset = typeof args.offset === 'number' ? args.offset : 0;
        const limit = typeof args.limit === 'number' ? args.limit : 20;
        if (args.project !== undefined) {
          const projectId = this.resolveProjectId(auth, args.project);
          return this.management.query(auth.actor, {
            operation: 'list_audit',
            target: { project_id: projectId },
            arguments: { offset, limit },
          });
        }
        const res = await this.management.query(auth.actor, {
          operation: 'list_audit',
          target: {},
          arguments: { offset, limit },
        });
        if (auth.token.project_ids && Array.isArray(res.audit)) {
          return {
            ...res,
            audit: this.filterMultiProjectResult(auth, res.audit as Record<string, unknown>[], item =>
              typeof item.project_id === 'string' ? item.project_id : undefined,
            ),
          };
        }
        return res;
      }

      default:
        return fail(404, 'agent_tool_not_found', 'tool');
    }
  }
}
