import { createHash } from 'node:crypto';
import type { Store } from '../storage/database.js';
import type { Actor } from '../app/auth.js';
import { authorize, type ActorContext } from '../identity/authorization.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, type Json } from '../core/security.js';
import {
  BOARD_CONFIG_LIMITS,
  BOARD_MANAGEMENT_COMMANDS,
  BOARD_MANAGEMENT_COMMAND_SET,
  BOARD_MANAGEMENT_QUERIES,
  BOARD_MANAGEMENT_QUERY_SET,
  BOARD_MANAGEMENT_READ_QUERY_SET,
  readProjectBoardRows,
} from './config.js';
export {
  BOARD_MANAGEMENT_COMMANDS,
  BOARD_MANAGEMENT_COMMAND_SET,
  BOARD_MANAGEMENT_QUERIES,
  BOARD_MANAGEMENT_QUERY_SET,
  BOARD_MANAGEMENT_READ_QUERY_SET,
};
import { getManagedBoardView, previewManagedBoardPatch } from './managed.js';
import {
  boardOriginView,
  boardStatus,
} from './state.js';
import { saveProjectBoardSettings } from './api.js';
import {
  BOARD_EXTENSION_LIMITS,
  createBoardExtension,
  deleteBoardExtensionRecord,
  getBoardExtensionDetail,
  getBoardExtensionRow,
  listBoardExtensionRuns,
  listBoardExtensions,
  parseBoardExtensionDraftOverride,
  projectExtensionRow,
  updateBoardExtension,
  type BoardExtensionDraftOverride,
  type BoardExtensionRunMode,
} from './extensions.js';
import {
  BOARD_SCRIPTS_LIMITS,
  deleteBoardScript,
  listBoardScripts,
  readBoardScript,
  saveBoardScript,
} from './scripts.js';
import {
  BOARD_DATA_LIMITS,
  deleteBoardData,
  listBoardData,
  readBoardData,
  saveBoardData,
} from './data.js';
import {
  buildBoardOidcConfigView,
  createBoardOidcRule,
  deleteBoardOidcRule,
  listBoardOidcUploads,
  updateBoardOidcRule,
} from './oidc.js';
import {
  buildBoardTaskDataConfigView,
  createBoardTaskDataRule,
  deleteBoardTaskDataRule,
  listBoardTaskDataWrites,
  updateBoardTaskDataRule,
} from './task-data.js';
import type { PublicBoards } from './service.js';
import { channelGet } from '../channels/repo.js';

export function boardConsolePath(projectId: string): string {
  return `#/projects/${projectId}/integrations?tab=board`;
}

/**
 * Enforces that only a human administrator's personal management assistant (or direct human session),
 * never a service principal or Feishu group-assistant binding, may read/write board scripts or mutate
 * public-board config and custom static-site tabs.
 */
export async function assertHumanBoardAdminActor(store: Store, actor: ActorContext): Promise<void> {
  const principal = store.directory.principal(actor.principal_id);
  if (!principal || principal.kind !== 'human') fail(403, 'capability_forbidden');
  if (await channelGet(store, 'SELECT 1 FROM channel_service_bindings WHERE principal_id=?', actor.principal_id)) fail(403, 'capability_forbidden');
}

function canConfigureBoard(actor: ActorContext, repositoryId: string): boolean {
  try {
    authorize(actor, 'config.write', { project_id: repositoryId });
    return true;
  } catch {
    return false;
  }
}

/**
 * Strips raw script contents before persisting `board.script.save` into `management_commands` and
 * redacts command metadata for `board.extension.save` / `board.extension.run`, computing deterministic
 * byte/SHA-256 summaries from `rawArgs` for idempotency hashing without storing secrets or large files
 * in command history.
 */
export function sanitizeBoardExtensionCommandArgs(
  store: Store,
  projectId: string,
  operation: string,
  cleanedArgs: Json,
  rawArgs: Json = cleanedArgs,
): Json {
  let compact: Json = cleanedArgs;
  if (operation === 'board.script.save' || operation === 'board.data.save') {
    const encoding = rawArgs.encoding === 'base64' ? 'base64' : 'utf8';
    const content = typeof rawArgs.content === 'string' ? rawArgs.content : '';
    const bytes = encoding === 'base64'
      ? Buffer.from(content.replace(/\s+/g, ''), 'base64')
      : Buffer.from(content, 'utf8');
    const { content: _ignoredContent, ...rest } = cleanedArgs;
    compact = {
      ...rest,
      encoding,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }
  return configuredRedactor(store, projectId).clean(compact) as Json;
}

export async function runBoardManagementQuery(
  store: Store,
  actor: ActorContext,
  _user: Actor,
  operation: string,
  projectId: string,
  args: Record<string, any>,
  projectRevision: string,
  boards?: PublicBoards,
): Promise<Json> {
  await assertHumanBoardAdminActor(store, actor);
  if (BOARD_MANAGEMENT_READ_QUERY_SET.has(operation)) {
    authorize(actor, 'tasks.read', { project_id: projectId });
  } else {
    authorize(actor, 'config.write', { project_id: projectId });
  }
  const [repo] = await store.pg.sql`SELECT full_name FROM repositories WHERE id=${projectId}`;
  if (!repo) return fail(404, 'repository_not_found');
  const fullName = String(repo.full_name);
  const origin = boardOriginView(store);
  const consolePath = boardConsolePath(projectId);

  if (operation === 'get_managed_board') {
    const view = await getManagedBoardView(store, projectId, boards?.directory);
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      managed_board: {
        exists: view.exists,
        slug: view.slug,
        title: view.title,
        enabled: view.enabled,
        draft_revision: view.draft_revision,
        published_revision: view.published_revision,
        published_at: view.published_at,
        has_unpublished_changes: view.has_unpublished_changes,
        public_url: view.public_url,
        draft: view.draft,
        block_index: view.block_index,
        ai_step_statuses: view.ai_step_statuses,
        available_data_files: view.available_data_files,
      },
      board_origin: origin,
      can_configure: canConfigureBoard(actor, projectId),
      console_path: `#/projects/${projectId}/board-editor`,
    } as unknown as Json;
  }

  if (operation === 'preview_managed_board_patch') {
    const preview = await previewManagedBoardPatch(store, projectId, {
      base_revision: args.base_revision,
      ...(args.target_block_id !== undefined ? { target_block_id: args.target_block_id } : {}),
      operations: args.operations,
      ...(args.summary !== undefined ? { summary: args.summary } : {}),
    });
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      can_configure: canConfigureBoard(actor, projectId),
      preview,
      console_path: `#/projects/${projectId}/board-editor`,
    } as unknown as Json;
  }

  if (operation === 'get_board_config') {
    const [rows, live] = await Promise.all([readProjectBoardRows(store, projectId), boardStatus(store, projectId)]);
    if (!rows) return fail(404, 'repository_not_found');
    const { installed: installedRow, job: jobRow, settings } = rows;
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      board_revision: settings.revision,
      board: {
        enabled: live.enabled,
        enabled_explicit: settings.enabled_explicit,
        state: live.state,
        url: live.url,
        installed: installedRow ? Boolean(installedRow.installed) : false,
        private: installedRow ? Boolean(installedRow.private) : null,
        last_collected_at: jobRow && Number(jobRow.last_collected_at) > 0 ? Number(jobRow.last_collected_at) : null,
        last_error: typeof jobRow?.last_error === 'string' && jobRow.last_error ? jobRow.last_error : null,
        updated_at: settings.updated_at,
        updated_by: settings.updated_by,
        config: settings.config,
      },
      board_origin: origin,
      can_configure: canConfigureBoard(actor, projectId),
      can_toggle_visibility: canConfigureBoard(actor, projectId),
      limits: BOARD_CONFIG_LIMITS,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'list_board_scripts') {
    if (!boards) return fail(503, 'board_service_unavailable');
    const listed = await listBoardScripts(boards.directory, projectId);
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      ...listed,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'read_board_script') {
    if (!boards) return fail(503, 'board_service_unavailable');
    const targetPath = typeof args.path === 'string' ? args.path.trim() : '';
    if (!targetPath) return fail(400, 'invalid_management_arguments', 'path');
    const script = await readBoardScript(boards.directory, projectId, targetPath);
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      script,
      limits: BOARD_SCRIPTS_LIMITS,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'list_board_data') {
    if (!boards) return fail(503, 'board_service_unavailable');
    const prefix = typeof args.prefix === 'string' && args.prefix.trim() ? args.prefix.trim() : undefined;
    const offset = Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
    const limit = Number.isSafeInteger(args.limit) && args.limit >= 1 ? Math.min(100, args.limit) : 100;
    const listed = await listBoardData(boards.directory, projectId, { prefix, offset, limit });
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      ...listed,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'read_board_data') {
    if (!boards) return fail(503, 'board_service_unavailable');
    const targetPath = typeof args.path === 'string' ? args.path.trim() : '';
    if (!targetPath) return fail(400, 'invalid_management_arguments', 'path');
    const file = await readBoardData(boards.directory, projectId, targetPath);
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      file,
      limits: BOARD_DATA_LIMITS,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'list_board_oidc_rules') {
    const view = await buildBoardOidcConfigView(store, projectId);
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      ...view,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'list_board_oidc_uploads') {
    const offset = Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
    const limit = Number.isSafeInteger(args.limit) && args.limit >= 1 ? Math.min(100, args.limit) : 30;
    const rows = await listBoardOidcUploads(store, projectId, limit + 1, offset);
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      uploads: slice,
      next_offset: hasMore ? offset + limit : null,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'list_board_task_data_rules') {
    const view = await buildBoardTaskDataConfigView(store, projectId);
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      ...view,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'list_board_task_data_writes') {
    const offset = Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
    const limit = Number.isSafeInteger(args.limit) && args.limit >= 1 ? Math.min(100, args.limit) : 30;
    const listed = await listBoardTaskDataWrites(store, projectId, { offset, limit });
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      ...listed,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'list_board_extensions') {
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      board_origin: origin,
      extensions: await listBoardExtensions(store, projectId),
      limits: BOARD_EXTENSION_LIMITS,
      console_path: consolePath,
    } as unknown as Json;
  }

  const slug = typeof args.slug === 'string' ? args.slug.trim().toLowerCase() : '';
  if (!slug) return fail(400, 'invalid_management_arguments', 'slug');

  if (operation === 'get_board_extension') {
    const detail = await getBoardExtensionDetail(store, projectId, slug);
    if (!detail) return fail(404, 'board_extension_not_found');
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      board_origin: origin,
      extension: detail,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'list_board_extension_runs') {
    const extRow = await getBoardExtensionRow(store, projectId, slug);
    if (!extRow) return fail(404, 'board_extension_not_found');
    const extId = String(extRow.id);
    const offset = Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
    const limit = Number.isSafeInteger(args.limit) && args.limit >= 1 ? Math.min(100, args.limit) : 25;
    const rows = await listBoardExtensionRuns(store, extId, limit + 1, offset);
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    return {
      project_id: projectId,
      slug: String(extRow.slug),
      revision: projectRevision,
      runs: slice,
      next_offset: hasMore ? offset + limit : null,
      console_path: consolePath,
    } as unknown as Json;
  }

  return fail(400, 'unknown_management_query');
}

export async function executeBoardManagementCommand(
  store: Store,
  actor: ActorContext,
  user: Actor,
  operation: string,
  projectId: string,
  args: Json,
  boards?: PublicBoards,
): Promise<Json> {
  await assertHumanBoardAdminActor(store, actor);
  const isSuperAdmin = user.role === 'super_admin';
  const configUrl = boardConsolePath(projectId);

  if (operation === 'board.settings.update') {
    const saved = await saveProjectBoardSettings(store, projectId, args, user.id);
    const live = await boardStatus(store, projectId);
    return {
      saved: true,
      project_id: projectId,
      board_revision: saved.revision,
      config: saved.config,
      board_url: live.url,
      queued: saved.queued,
      configuration_url: configUrl,
    } as unknown as Json;
  }

  if (operation === 'board.script.save') {
    if (!boards) return fail(503, 'board_service_unavailable');
    const saved = await saveBoardScript(store, boards.directory, projectId, args, user.id);
    return {
      ...saved,
      configuration_url: configUrl,
    } as unknown as Json;
  }

  if (operation === 'board.script.delete') {
    if (!boards) return fail(503, 'board_service_unavailable');
    const deleted = await deleteBoardScript(store, boards.directory, projectId, args.path, user.id);
    return {
      ...deleted,
      configuration_url: configUrl,
    } as unknown as Json;
  }

  if (operation === 'board.data.save') {
    if (!boards) return fail(503, 'board_service_unavailable');
    const saved = await saveBoardData(store, boards.directory, projectId, args, user.id);
    return {
      ...saved,
      configuration_url: configUrl,
    } as unknown as Json;
  }

  if (operation === 'board.data.delete') {
    if (!boards) return fail(503, 'board_service_unavailable');
    const deleted = await deleteBoardData(store, boards.directory, projectId, args.path, user.id);
    return {
      ...deleted,
      configuration_url: configUrl,
    } as unknown as Json;
  }

  if (operation === 'board.oidc_rule.save') {
    const ruleId = typeof args.id === 'string' ? args.id.trim() : '';
    if (!ruleId) {
      const created = await createBoardOidcRule(store, projectId, args, user.id);
      return {
        created: true,
        rule: created as unknown as Json,
        configuration_url: configUrl,
      };
    }
    const { id: _ignoredId, ...rest } = args;
    const updated = await updateBoardOidcRule(store, projectId, ruleId, rest, user.id);
    return {
      created: false,
      rule: updated as unknown as Json,
      configuration_url: configUrl,
    };
  }

  if (operation === 'board.oidc_rule.delete') {
    const ruleId = typeof args.id === 'string' ? args.id.trim() : '';
    if (!ruleId) return fail(400, 'invalid_management_arguments', 'id');
    const deleted = await deleteBoardOidcRule(store, projectId, ruleId, user.id);
    return {
      ...deleted,
      configuration_url: configUrl,
    } as unknown as Json;
  }

  if (operation === 'board.task_data_rule.save') {
    const ruleId = typeof args.id === 'string' ? args.id.trim() : '';
    if (!ruleId) {
      const created = await createBoardTaskDataRule(store, projectId, args, user.id);
      return {
        created: true,
        rule: created as unknown as Json,
        configuration_url: configUrl,
      };
    }
    const { id: _ignoredId, ...rest } = args;
    const updated = await updateBoardTaskDataRule(store, projectId, ruleId, rest, user.id);
    return {
      created: false,
      rule: updated as unknown as Json,
      configuration_url: configUrl,
    };
  }

  if (operation === 'board.task_data_rule.delete') {
    const ruleId = typeof args.id === 'string' ? args.id.trim() : '';
    if (!ruleId) return fail(400, 'invalid_management_arguments', 'id');
    const deleted = await deleteBoardTaskDataRule(store, projectId, ruleId, user.id);
    return {
      ...deleted,
      configuration_url: configUrl,
    } as unknown as Json;
  }

  if (operation === 'board.extension.save') {
    const slug = typeof args.slug === 'string' ? args.slug.trim().toLowerCase() : '';
    if (!slug) return fail(400, 'invalid_board_extension_slug', 'slug');
    const existing = await getBoardExtensionRow(store, projectId, slug);
    if (!existing) {
      const created = await createBoardExtension(store, projectId, args, user.id, { isSuperAdmin });
      if (boards) await boards.syncManifestAndPruneExtension(projectId).catch(() => {});
      return {
        created: true,
        extension: created as unknown as Json,
        configuration_url: configUrl,
      };
    }
    const { slug: _ignoredSlug, ...rest } = args;
    const current = projectExtensionRow(existing);
    const updated = await updateBoardExtension(
      store,
      projectId,
      slug,
      { ...rest, expected_revision: current.revision },
      user.id,
      { isSuperAdmin },
    );
    if (boards && updated.metadataChanged) {
      await boards.syncManifestAndPruneExtension(projectId).catch(() => {});
    }
    return {
      created: false,
      extension: updated.detail as unknown as Json,
      configuration_url: configUrl,
    };
  }

  if (operation === 'board.extension.run') {
    if (!boards) return fail(503, 'board_service_unavailable');
    const slug = typeof args.slug === 'string' ? args.slug.trim().toLowerCase() : '';
    if (!slug) return fail(400, 'invalid_board_extension_slug', 'slug');
    const mode: BoardExtensionRunMode = args.mode === undefined
      ? 'dry_run'
      : (args.mode === 'dry_run' || args.mode === 'publish' ? args.mode : fail(400, 'invalid_board_extension_run_mode', 'mode'));
    let draft: BoardExtensionDraftOverride | undefined;
    if (args.draft !== undefined) {
      if (mode !== 'dry_run') return fail(400, 'board_extension_draft_dry_run_only', 'draft');
      draft = await parseBoardExtensionDraftOverride(store, projectId, slug, args.draft, isSuperAdmin);
    }
    store.audit(user.id, `repository.board.extension_${mode}_requested`, `${projectId}/${slug}`, projectId);
    const run = await boards.runExtension({
      repositoryId: projectId,
      slug,
      mode,
      triggerKind: 'assistant',
      triggerRef: `principal:${actor.principal_id}`,
      draft,
    });
    const [fresh, live] = await Promise.all([getBoardExtensionDetail(store, projectId, slug), boardStatus(store, projectId)]);
    return {
      run: run as unknown as Json,
      ...(fresh ? { extension: fresh as unknown as Json } : {}),
      board_url: live.url ? `${live.url}#${encodeURIComponent(slug)}` : null,
      configuration_url: configUrl,
    };
  }

  if (operation === 'board.extension.delete') {
    const slug = typeof args.slug === 'string' ? args.slug.trim().toLowerCase() : '';
    if (!slug) return fail(400, 'invalid_board_extension_slug', 'slug');
    const deleted = await deleteBoardExtensionRecord(store, projectId, slug, user.id);
    if (boards) await boards.syncManifestAndPruneExtension(projectId, { removeSlug: deleted.slug }).catch(() => {});
    return {
      ...deleted,
      configuration_url: configUrl,
    };
  }

  return fail(409, operation.replaceAll('.', '_') + '_not_registered');
}
