import { createHash } from 'node:crypto';
import type { Store } from '../storage/database.js';
import type { Actor } from '../app/auth.js';
import { authorize, type ActorContext } from '../identity/authorization.js';
import { configuredRedactor, publicContent } from '../core/redaction.js';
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
import { previewBoardExtensionChange } from './editor-change.js';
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
import {
  BOARD_REPORT_LIMITS,
  deleteBoardReportPeriod,
  listAvailableBoardWidgets,
  readBoardReportBundle,
  rolloverBoardReportPeriod,
  saveBoardReportPeriod,
  saveBoardReportRoadmap,
  startBoardReportCycle,
  syncBoardReportDraftInherited,
  type BoardReportPeriodView,
} from './reports.js';
import { resolveRepositoryBoardLocation } from './editor-preview.js';
import type { PublicBoards } from './service.js';
import { channelGet } from '../channels/repo.js';

function compactReportForAssistant(report: BoardReportPeriodView | null): Json | null {
  if (!report) return null;
  const { archive_snapshot, ...rest } = report;
  const archive_snapshot_summary = archive_snapshot
    ? {
        captured_at: archive_snapshot.captured_at,
        snapshot_generated_at: archive_snapshot.snapshot_generated_at,
        delivery_sampled_at: archive_snapshot.delivery_sampled_at,
        has_snapshot_slice: Boolean(archive_snapshot.snapshot_slice),
        has_delivery_7d: Boolean(archive_snapshot.delivery_7d),
        has_delivery_30d: Boolean(archive_snapshot.delivery_30d),
        extension_summary_count: archive_snapshot.extension_summaries.length,
        archived_widget_count: archive_snapshot.archived_widgets?.length ?? 0,
        filter_group_counts: {
          prs: archive_snapshot.filter_groups.prs.length,
          issues: archive_snapshot.filter_groups.issues.length,
        },
      }
    : null;
  return {
    ...rest,
    has_archive_snapshot: Boolean(archive_snapshot),
    archive_snapshot_summary,
  } as unknown as Json;
}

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
  if (operation === 'board.report.roadmap.save' || operation === 'board.report.period.save') {
    const redactor = configuredRedactor(store, projectId);
    const bytes = Buffer.from(JSON.stringify(rawArgs), 'utf8');
    return publicContent({
      ...(typeof cleanedArgs.period_key === 'string' ? { period_key: cleanedArgs.period_key } : {}),
      ...(typeof cleanedArgs.period_label === 'string' ? { period_label: cleanedArgs.period_label } : {}),
      ...(typeof cleanedArgs.health_status === 'string' ? { health_status: cleanedArgs.health_status } : {}),
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }, redactor) as Json;
  }
  return configuredRedactor(store, projectId).clean(compact) as Json;
}

export async function runBoardManagementQuery(
  store: Store,
  actor: ActorContext,
  user: Actor,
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

  if (operation === 'preview_board_extension_change') {
    const preview = await previewBoardExtensionChange(store, boards, actor, user, projectId, {
      slug: args.slug,
      expected_revision: args.expected_revision,
      expected_scripts_revision: args.expected_scripts_revision,
      summary: args.summary,
      ...(args.script_changes !== undefined ? { script_changes: args.script_changes } : {}),
      ...(args.extension_patch !== undefined ? { extension_patch: args.extension_patch } : {}),
      ...(args.run_dry_run !== undefined ? { run_dry_run: args.run_dry_run } : {}),
    });
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      can_configure: canConfigureBoard(actor, projectId),
      preview,
      console_path: `#/projects/${projectId}/board-editor?tab=${encodeURIComponent(preview.slug)}`,
    } as unknown as Json;
  }

  if (operation === 'get_board_report') {
    const periodKey = typeof args.period_key === 'string' && args.period_key.trim() ? args.period_key.trim() : undefined;
    let activePath: string | null = null;
    if (boards) {
      try {
        activePath = (await resolveRepositoryBoardLocation(store, boards.directory, projectId))?.activePath ?? null;
      } catch {
        activePath = null;
      }
    }
    const canConfigure = canConfigureBoard(actor, projectId);
    const [bundle, live, availableWidgets] = await Promise.all([
      readBoardReportBundle(store, projectId, periodKey, { includeDrafts: canConfigure }),
      boardStatus(store, projectId),
      listAvailableBoardWidgets(store, projectId, activePath),
    ]);
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      schedule: bundle.schedule,
      roadmap_revision: bundle.settings.revision,
      roadmap: bundle.settings.roadmap,
      defaults: bundle.settings.defaults,
      filter_groups: bundle.settings.filter_groups,
      roadmap_updated_at: bundle.settings.updated_at,
      periods: bundle.periods,
      selected_period_key: bundle.selected_period_key,
      draft_period_key: bundle.draft_period_key,
      ...(bundle.requested_period_missing ? { requested_period_missing: true } : {}),
      report: compactReportForAssistant(bundle.report),
      previous_cycle: bundle.previous_cycle,
      available_widgets: availableWidgets,
      can_configure: canConfigure,
      board_url: live.url ? `${live.url}#management` : null,
      limits: BOARD_REPORT_LIMITS,
      console_path: `#/projects/${projectId}/board-editor?tab=management`,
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

  if (operation === 'board.report.roadmap.save') {
    const settings = await saveBoardReportRoadmap(store, projectId, args, user.id);
    const live = await boardStatus(store, projectId);
    return {
      saved: true,
      project_id: projectId,
      settings: settings as unknown as Json,
      board_url: live.url ? `${live.url}#management` : null,
      configuration_url: `#/projects/${projectId}/board-editor?tab=management`,
    };
  }

  if (operation === 'board.report.period.save') {
    const periodKey = typeof args.period_key === 'string' ? args.period_key.trim() : '';
    if (!periodKey) return fail(400, 'invalid_board_report_period_key', 'period_key');
    const { period_key: _ignoredPeriodKey, ...rest } = args;
    let activePath: string | null = null;
    if (boards) {
      try {
        activePath = (await resolveRepositoryBoardLocation(store, boards.directory, projectId))?.activePath ?? null;
      } catch {
        activePath = null;
      }
    }
    const saved = await saveBoardReportPeriod(store, projectId, periodKey, rest, user.id, {
      partial: true,
      activePath,
      boardDirectory: boards?.directory,
    });
    const live = await boardStatus(store, projectId);
    return {
      saved: true,
      created: saved.created,
      project_id: projectId,
      report: compactReportForAssistant(saved.report),
      board_url: live.url ? `${live.url}#management` : null,
      configuration_url: `#/projects/${projectId}/board-editor?tab=management`,
    };
  }

  if (operation === 'board.report.period.rollover') {
    const periodKey = typeof args.period_key === 'string' ? args.period_key.trim() : '';
    if (!periodKey) return fail(400, 'invalid_board_report_period_key', 'period_key');
    const { period_key: _ignoredPeriodKey, ...rest } = args;
    let activePath: string | null = null;
    if (boards) {
      try {
        activePath = (await resolveRepositoryBoardLocation(store, boards.directory, projectId))?.activePath ?? null;
      } catch {
        activePath = null;
      }
    }
    const rolled = await rolloverBoardReportPeriod(store, projectId, periodKey, rest, user.id, {
      activePath,
      boardDirectory: boards?.directory,
    });
    const live = await boardStatus(store, projectId);
    return {
      rolled_over: true,
      project_id: projectId,
      ...rolled,
      report: compactReportForAssistant(rolled.report),
      board_url: live.url ? `${live.url}#management` : null,
      configuration_url: `#/projects/${projectId}/board-editor?tab=management`,
    } as unknown as Json;
  }

  if (operation === 'board.report.period.delete') {
    const periodKey = typeof args.period_key === 'string' ? args.period_key.trim() : '';
    if (!periodKey) return fail(400, 'invalid_board_report_period_key', 'period_key');
    const deleted = await deleteBoardReportPeriod(store, projectId, periodKey, user.id, {
      boardDirectory: boards?.directory,
    });
    return {
      ...deleted,
      project_id: projectId,
      configuration_url: `#/projects/${projectId}/board-editor?tab=management`,
    };
  }

  if (operation === 'board.report.cycle.start') {
    const periodKey = typeof args.period_key === 'string' ? args.period_key.trim() : '';
    if (!periodKey) return fail(400, 'invalid_board_report_period_key', 'period_key');
    const { period_key: _ignoredPeriodKey, ...rest } = args;
    let activePath: string | null = null;
    if (boards) {
      try {
        activePath = (await resolveRepositoryBoardLocation(store, boards.directory, projectId))?.activePath ?? null;
      } catch {
        activePath = null;
      }
    }
    const started = await startBoardReportCycle(store, projectId, periodKey, rest, user.id, {
      activePath,
      boardDirectory: boards?.directory,
    });
    const live = await boardStatus(store, projectId);
    return {
      started: true,
      project_id: projectId,
      ...started,
      report: compactReportForAssistant(started.report),
      board_url: live.url ? `${live.url}#management` : null,
      configuration_url: `#/projects/${projectId}/board-editor?tab=management`,
    } as unknown as Json;
  }

  if (operation === 'board.report.cycle.sync_inherited') {
    const periodKey = typeof args.period_key === 'string' ? args.period_key.trim() : '';
    if (!periodKey) return fail(400, 'invalid_board_report_period_key', 'period_key');
    const { period_key: _ignoredPeriodKey, ...rest } = args;
    const synced = await syncBoardReportDraftInherited(store, projectId, periodKey, rest, user.id);
    return {
      synced: true,
      project_id: projectId,
      ...synced,
      report: compactReportForAssistant(synced.report),
      configuration_url: `#/projects/${projectId}/board-editor?tab=management`,
    } as unknown as Json;
  }

  return fail(409, operation.replaceAll('.', '_') + '_not_registered');
}
