import type { Row, Store } from '../storage/database.js';
import { type Actor, repository, superAdmin } from '../app/auth.js';
import { authorize, resolveActorProjectRole } from '../identity/authorization.js';
import { fail, fields, type Json } from '../core/security.js';
import {
  BOARD_CONFIG_LIMITS,
  parseProjectBoardConfigInput,
  projectBoardSettings,
  readProjectBoardRows,
  type ProjectBoardConfig,
} from './config.js';
import {
  boardOriginView,
  boardStatus,
  independentBoardOrigin,
  publishedRepositories,
  queueBoard,
  setRepositoryBoardVisibility,
} from './state.js';
import {
  BOARD_EXTENSION_LIMITS,
  createBoardExtension,
  deleteBoardExtensionRecord,
  getBoardExtensionDetail,
  getBoardExtensionRow,
  getBoardExtensionRun,
  listBoardExtensionRuns,
  listBoardExtensions,
  parseBoardExtensionDraftOverride,
  updateBoardExtension,
  type BoardExtensionDraftOverride,
  type BoardExtensionRunMode,
} from './extensions.js';
import {
  BOARD_SCRIPTS_LIMITS,
  boardScriptsRevision,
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
import { assertHumanBoardAdminActor } from './management.js';
import type { PublicBoards } from './service.js';
import { oldRows } from '../tasks/repo/shape.js';
import {
  findExtensionPublishedArtifactDir,
  findLatestExtensionPreviewRun,
  hasBuiltinBoardSnapshot,
  issueBuiltinEditorPreviewSession,
  issueEditorPreviewSession,
  resolveRepositoryBoardLocation,
} from './editor-preview.js';
import {
  BOARD_EDITOR_TEMPLATES,
  createBoardExtensionFromTemplate,
} from './editor-templates.js';
import { applyBoardExtensionPreview } from './editor-change.js';
import {
  BOARD_REPORT_LIMITS,
  buildBoardReportScheduleView,
  deleteBoardReportPeriod,
  listAvailableBoardWidgets,
  readBoardReportBundle,
  readBoardReportSchedule,
  rolloverBoardReportPeriod,
  saveBoardReportPeriod,
  saveBoardReportRoadmap,
  saveBoardReportSchedule,
  startBoardReportCycle,
  syncBoardReportDraftInherited,
} from './reports.js';
import { saveBoardReportAsset } from './report-assets.js';

function canConfigureRepository(user: Actor, repositoryId: string): boolean {
  try {
    if (user.context) authorize(user.context, 'config.write', { project_id: repositoryId });
    return true;
  } catch {
    return false;
  }
}

async function canToggleRepositoryVisibility(store: Store, user: Actor, repositoryId: string): Promise<boolean> {
  if (!canConfigureRepository(user, repositoryId)) return false;
  if (!user.context) return true;
  try {
    await assertHumanBoardAdminActor(store, user.context);
    return true;
  } catch {
    return false;
  }
}

async function assertBoardScriptsAccess(store: Store, user: Actor, repositoryId: string): Promise<void> {
  if (user.context) {
    await assertHumanBoardAdminActor(store, user.context);
    authorize(user.context, 'config.write', { project_id: repositoryId });
  }
}

async function projectBoardView(store: Store, user: Actor, repositoryId: string): Promise<Json> {
  const [rows, live] = await Promise.all([readProjectBoardRows(store, repositoryId), boardStatus(store, repositoryId)]);
  if (!rows) return fail(404, 'repository_not_found');
  const { installed: installedRow, job: jobRow, settings } = rows;
  const origin = boardOriginView(store);
  const roleInfo = resolveActorProjectRole(store, user.context?.principal_id ?? user.id, repositoryId, { actor: user.context, accountRole: user.role });

  return {
    board: {
      enabled: live.enabled,
      enabled_explicit: settings.enabled_explicit,
      state: live.state,
      url: live.url,
      installed: installedRow ? Boolean(installedRow.installed) : false,
      private: installedRow ? Boolean(installedRow.private) : null,
      last_collected_at: jobRow && Number(jobRow.last_collected_at) > 0 ? Number(jobRow.last_collected_at) : null,
      last_error: typeof jobRow?.last_error === 'string' && jobRow.last_error ? jobRow.last_error : null,
      revision: settings.revision,
      updated_at: settings.updated_at,
      updated_by: settings.updated_by,
      config: settings.config,
    },
    board_origin: origin,
    can_configure: canConfigureRepository(user, repositoryId),
    can_toggle_visibility: await canToggleRepositoryVisibility(store, user, repositoryId),
    ...(roleInfo ? { my_role: roleInfo.role, my_role_sources: roleInfo.sources, can_write_tasks: roleInfo.can_write } : {}),
    limits: BOARD_CONFIG_LIMITS,
  };
}

export interface SaveProjectBoardSettingsResult {
  revision: number;
  config: ProjectBoardConfig;
  queued: boolean;
}

export async function saveProjectBoardSettings(
  store: Store,
  repositoryId: string,
  input: Json,
  actorId: string,
  options: { expectedRevision?: number } = {},
): Promise<SaveProjectBoardSettingsResult> {
  const saved = await store.pg.transaction(async sql => {
    const [repo] = await sql`SELECT full_name FROM repositories WHERE id=${repositoryId} FOR NO KEY UPDATE`;
    if (!repo) return fail(404, 'repository_not_found');
    const fullName = String(repo.full_name);
    // The repository also serializes the first save, when the settings row does not exist yet.
    const [row] = oldRows(await sql`SELECT repository_id, enabled, enabled_explicit, config_json, revision, updated_at, updated_by
      FROM public_board_settings WHERE repository_id=${repositoryId} FOR UPDATE`) as Row[];
    const current = projectBoardSettings(repositoryId, fullName, row);
    if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
      fail(409, 'board_config_revision_conflict');
    }
    const nextConfig = parseProjectBoardConfigInput(input, current.config, fullName);
    const nextRevision = current.revision + 1;
    const now = new Date();
    const internalExplicit = input.internal_contributors === null
      ? false
      : input.internal_contributors !== undefined
        ? true
        : current.internal_contributors_explicit;
    const persisted: Record<string, unknown> = { ...nextConfig };
    if (!internalExplicit) delete persisted.internal_contributors;
    await sql`INSERT INTO public_board_settings(repository_id, enabled, enabled_explicit, config_json, revision, updated_at, updated_by)
       VALUES(${repositoryId}, 0, 0, ${JSON.stringify(persisted)}, ${nextRevision}, ${now}, ${actorId})
       ON CONFLICT(repository_id) DO UPDATE SET
         config_json = excluded.config_json,
         revision = excluded.revision,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`;
    store.audit(actorId, 'repository.board.config_updated', repositoryId, repositoryId);
    return { revision: nextRevision, config: nextConfig };
  });
  // Whether it is published is read once the settings are saved.
  const published = (await publishedRepositories(store, repositoryId)).find(row => String(row.repository_id) === repositoryId);
  const hasBoardOrigin = Boolean(independentBoardOrigin(store));
  if (published && hasBoardOrigin) {
    await queueBoard(store, String(published.account_id), repositoryId, { immediate: true, scopes: ['all'] });
  }
  return { ...saved, queued: Boolean(published && hasBoardOrigin) };
}

export async function publicBoardApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
  boards?: PublicBoards,
  fallbackPublicOrigin?: string,
  runtime: { consoleOrigin?: string } = {},
): Promise<Json | undefined> {
  // Global weekly management-report archive & rollover schedule: /api/public-board/report-schedule
  if (url.pathname === '/api/public-board/report-schedule') {
    if (method === 'GET') {
      const schedule = readBoardReportSchedule(store);
      return {
        schedule: buildBoardReportScheduleView(schedule) as unknown as Json,
        can_configure: user.role === 'super_admin',
      };
    }
    if (method === 'PUT') {
      superAdmin(user);
      const saved = await saveBoardReportSchedule(store, input, user.id);
      return {
        schedule: saved as unknown as Json,
        can_configure: true,
      };
    }
    return fail(405, 'method_not_allowed');
  }

  // 0. Unified visual public board editor bootstrap, builtin preview & starter templates: /api/repositories/:id/board/editor[/...]
  const editorMatch = /^\/api\/repositories\/([^/]+)\/board\/editor(?:\/(templates|from-template|builtin-preview-session))?$/.exec(url.pathname);
  if (editorMatch) {
    const repoId = editorMatch[1]!;
    const sub = editorMatch[2];
    repository(store, user, repoId);
    if (user.context) await assertHumanBoardAdminActor(store, user.context);

    if (!sub && method === 'GET') {
      const [rows, live, extensions] = await Promise.all([
        readProjectBoardRows(store, repoId),
        boardStatus(store, repoId),
        listBoardExtensions(store, repoId),
      ]);
      if (!rows) return fail(404, 'repository_not_found');
      const origin = boardOriginView(store);
      const canConfigure = await canToggleRepositoryVisibility(store, user, repoId);
      const scriptsRev = boardScriptsRevision(store, repoId);
      let location: { boardRoot: string; activePath: string | null } | null = null;
      if (boards) {
        try {
          location = await resolveRepositoryBoardLocation(store, boards.directory, repoId);
        } catch {
          location = null;
        }
      }
      const hasBuiltinSnapshot = location ? await hasBuiltinBoardSnapshot(location) : false;
      const enrichedExtensions = await Promise.all(extensions.map(async ext => {
        const publishedDir = location ? await findExtensionPublishedArtifactDir(location, ext.slug) : null;
        const latestPreview = location ? await findLatestExtensionPreviewRun(location.boardRoot, ext.slug) : null;
        return {
          ...ext,
          has_published_artifact: Boolean(publishedDir),
          latest_preview_run_id: latestPreview?.runId ?? null,
          public_tab_url: live.url ? `${live.url}#${encodeURIComponent(ext.slug)}` : null,
        };
      }));
      return {
        board: {
          enabled: live.enabled,
          state: live.state,
          url: live.url,
          revision: rows.settings.revision,
          config: rows.settings.config,
          has_builtin_snapshot: hasBuiltinSnapshot,
        },
        board_origin: origin as unknown as Json,
        can_configure: canConfigure,
        scripts_revision: scriptsRev,
        extensions: enrichedExtensions as unknown as Json,
        templates: BOARD_EDITOR_TEMPLATES as unknown as Json,
        limits: BOARD_EXTENSION_LIMITS as unknown as Json,
      };
    }

    if (sub === 'templates' && method === 'GET') {
      return { templates: BOARD_EDITOR_TEMPLATES as unknown as Json };
    }

    if (sub === 'builtin-preview-session' && method === 'POST') {
      if (!boards) return fail(503, 'board_service_unavailable');
      const consoleOrigin = runtime.consoleOrigin || fallbackPublicOrigin || url.origin;
      const session = await issueBuiltinEditorPreviewSession(store, boards.directory, repoId, input, {
        consoleOrigin,
        principalId: user.context?.principal_id ?? user.id,
      });
      return session as unknown as Json;
    }

    if (sub === 'from-template' && method === 'POST') {
      await assertBoardScriptsAccess(store, user, repoId);
      if (!boards) return fail(503, 'board_service_unavailable');
      const created = await createBoardExtensionFromTemplate(store, boards.directory, repoId, input, user.id, {
        isSuperAdmin: user.role === 'super_admin',
      });
      await boards.syncManifestAndPruneExtension(repoId).catch(() => {});
      return created as unknown as Json;
    }

    return fail(405, 'method_not_allowed');
  }

  // 1. Project board settings & built-in collect trigger.
  const baseMatch = /^\/api\/repositories\/([^/]+)\/board(?:\/(collect))?$/.exec(url.pathname);
  if (baseMatch) {
    const repoId = baseMatch[1]!;
    const sub = baseMatch[2];
    repository(store, user, repoId);

    if (!sub && method === 'GET') {
      return await projectBoardView(store, user, repoId);
    }

    if (!sub && method === 'PATCH') {
      if (user.context) {
        await assertHumanBoardAdminActor(store, user.context);
        authorize(user.context, 'config.write', { project_id: repoId });
      }
      fields(input, ['enabled']);
      if (typeof input.enabled !== 'boolean') return fail(400, 'invalid_board_enabled');
      await setRepositoryBoardVisibility(store, repoId, input.enabled, user.id);
      return await projectBoardView(store, user, repoId);
    }

    if (!sub && method === 'PUT') {
      if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
      const expectedRevision = input.expected_revision;
      if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        return fail(400, 'expected_revision_required', 'expected_revision');
      }
      await saveProjectBoardSettings(store, repoId, input, user.id, { expectedRevision });
      return await projectBoardView(store, user, repoId);
    }

    if (sub === 'collect' && method === 'POST') {
      if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
      fields(input, []);
      if (!independentBoardOrigin(store)) return fail(409, 'board_origin_required');
      const published = (await publishedRepositories(store, repoId)).find(row => String(row.repository_id) === repoId);
      if (!published) return fail(409, 'board_not_enabled');
      await queueBoard(store, String(published.account_id), repoId, { immediate: true, scopes: ['all'] });
      store.audit(user.id, 'repository.board.collect_requested', repoId, repoId);
      return await projectBoardView(store, user, repoId);
    }

    return fail(405, 'method_not_allowed');
  }

  // 2. Project independent board scripts directory: /api/repositories/:id/board/scripts
  const scriptsMatch = /^\/api\/repositories\/([^/]+)\/board\/scripts$/.exec(url.pathname);
  if (scriptsMatch) {
    const repoId = scriptsMatch[1]!;
    repository(store, user, repoId);
    await assertBoardScriptsAccess(store, user, repoId);
    if (!boards) return fail(503, 'board_service_unavailable');

    if (method === 'GET') {
      const targetPath = url.searchParams.get('path');
      if (targetPath !== null) {
        const script = await readBoardScript(boards.directory, repoId, targetPath);
        return {
          script: script as unknown as Json,
          limits: BOARD_SCRIPTS_LIMITS as unknown as Json,
        };
      }
      const listed = await listBoardScripts(boards.directory, repoId);
      return listed as unknown as Json;
    }
    if (method === 'PUT') {
      const saved = await saveBoardScript(store, boards.directory, repoId, input, user.id);
      return saved as unknown as Json;
    }
    if (method === 'DELETE') {
      fields(input, ['path']);
      const targetPath = input.path !== undefined ? input.path : url.searchParams.get('path');
      const deleted = await deleteBoardScript(store, boards.directory, repoId, targetPath, user.id);
      return deleted as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  // 2b. Project board data storage ($BOARD_DATA_DIR): /api/repositories/:id/board/data
  const dataMatch = /^\/api\/repositories\/([^/]+)\/board\/data$/.exec(url.pathname);
  if (dataMatch) {
    const repoId = dataMatch[1]!;
    repository(store, user, repoId);
    await assertBoardScriptsAccess(store, user, repoId);
    if (!boards) return fail(503, 'board_service_unavailable');

    if (method === 'GET') {
      const targetPath = url.searchParams.get('path');
      if (targetPath !== null) {
        const file = await readBoardData(boards.directory, repoId, targetPath);
        return {
          file: file as unknown as Json,
          limits: BOARD_DATA_LIMITS as unknown as Json,
        };
      }
      const prefix = url.searchParams.get('prefix') || undefined;
      const rawOffset = url.searchParams.get('offset');
      const rawLimit = url.searchParams.get('limit');
      const offset = rawOffset !== null && /^\d+$/.test(rawOffset) ? Number(rawOffset) : undefined;
      const limit = rawLimit !== null && /^\d+$/.test(rawLimit) ? Number(rawLimit) : undefined;
      const listed = await listBoardData(boards.directory, repoId, { prefix, offset, limit });
      return listed as unknown as Json;
    }
    if (method === 'PUT') {
      const saved = await saveBoardData(store, boards.directory, repoId, input, user.id);
      return saved as unknown as Json;
    }
    if (method === 'DELETE') {
      fields(input, ['path']);
      const targetPath = input.path !== undefined ? input.path : url.searchParams.get('path');
      const deleted = await deleteBoardData(store, boards.directory, repoId, targetPath, user.id);
      return deleted as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  // 2c. Project GitHub Actions OIDC upload rules: /api/repositories/:id/board/oidc-rules[/:ruleId]
  const oidcRulesMatch = /^\/api\/repositories\/([^/]+)\/board\/oidc-rules(?:\/([^/]+))?$/.exec(url.pathname);
  if (oidcRulesMatch) {
    const repoId = oidcRulesMatch[1]!;
    const ruleId = oidcRulesMatch[2] ? decodeURIComponent(oidcRulesMatch[2]!).trim() : undefined;
    repository(store, user, repoId);
    await assertBoardScriptsAccess(store, user, repoId);

    if (!ruleId) {
      if (method === 'GET') {
        return await buildBoardOidcConfigView(store, repoId, fallbackPublicOrigin);
      }
      if (method === 'POST') {
        const rule = await createBoardOidcRule(store, repoId, input, user.id);
        return { rule: rule as unknown as Json };
      }
      return fail(405, 'method_not_allowed');
    }

    if (method === 'PUT') {
      const rule = await updateBoardOidcRule(store, repoId, ruleId, input, user.id);
      return { rule: rule as unknown as Json };
    }
    if (method === 'DELETE') {
      fields(input, []);
      return await deleteBoardOidcRule(store, repoId, ruleId, user.id) as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  // 2d. Project GitHub Actions OIDC upload receipts: /api/repositories/:id/board/oidc-uploads
  const oidcUploadsMatch = /^\/api\/repositories\/([^/]+)\/board\/oidc-uploads$/.exec(url.pathname);
  if (oidcUploadsMatch) {
    const repoId = oidcUploadsMatch[1]!;
    repository(store, user, repoId);
    await assertBoardScriptsAccess(store, user, repoId);
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    const rawLimit = url.searchParams.get('limit');
    const rawOffset = url.searchParams.get('offset');
    const limit = rawLimit !== null && /^\d+$/.test(rawLimit) ? Number(rawLimit) : 30;
    const offset = rawOffset !== null && /^\d+$/.test(rawOffset) ? Number(rawOffset) : 0;
    return {
      uploads: await listBoardOidcUploads(store, repoId, limit, offset) as unknown as Json,
    };
  }

  // 2e. Project AI Task Board Data Rules: /api/repositories/:id/board/task-data-rules[/:ruleId]
  const taskDataRulesMatch = /^\/api\/repositories\/([^/]+)\/board\/task-data-rules(?:\/([^/]+))?$/.exec(url.pathname);
  if (taskDataRulesMatch) {
    const repoId = taskDataRulesMatch[1]!;
    const ruleId = taskDataRulesMatch[2] ? decodeURIComponent(taskDataRulesMatch[2]!).trim() : undefined;
    repository(store, user, repoId);
    await assertBoardScriptsAccess(store, user, repoId);

    if (!ruleId) {
      if (method === 'GET') {
        return await buildBoardTaskDataConfigView(store, repoId);
      }
      if (method === 'POST') {
        const rule = await createBoardTaskDataRule(store, repoId, input, user.id);
        return { rule: rule as unknown as Json };
      }
      return fail(405, 'method_not_allowed');
    }

    if (method === 'PUT') {
      const rule = await updateBoardTaskDataRule(store, repoId, ruleId, input, user.id);
      return { rule: rule as unknown as Json };
    }
    if (method === 'DELETE') {
      fields(input, []);
      return await deleteBoardTaskDataRule(store, repoId, ruleId, user.id) as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  // 2f. Project AI Task Board Data Write Receipts: /api/repositories/:id/board/task-data-writes
  const taskDataWritesMatch = /^\/api\/repositories\/([^/]+)\/board\/task-data-writes$/.exec(url.pathname);
  if (taskDataWritesMatch) {
    const repoId = taskDataWritesMatch[1]!;
    repository(store, user, repoId);
    await assertBoardScriptsAccess(store, user, repoId);
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    const rawLimit = url.searchParams.get('limit');
    const rawOffset = url.searchParams.get('offset');
    const limit = rawLimit !== null && /^\d+$/.test(rawLimit) ? Number(rawLimit) : 30;
    const offset = rawOffset !== null && /^\d+$/.test(rawOffset) ? Number(rawOffset) : 0;
    const taskId = url.searchParams.get('task_id') || undefined;
    return await listBoardTaskDataWrites(store, repoId, { offset, limit, taskId }) as unknown as Json;
  }

  // 2g-0. Project management report image asset upload: POST /api/repositories/:id/board/report-assets
  const reportAssetsMatch = /^\/api\/repositories\/([^/]+)\/board\/report-assets$/.exec(url.pathname);
  if (reportAssetsMatch) {
    const repoId = reportAssetsMatch[1]!;
    repository(store, user, repoId);
    await assertBoardScriptsAccess(store, user, repoId);
    if (!boards) return fail(503, 'board_service_unavailable');
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    const saved = await saveBoardReportAsset(store, boards.directory, repoId, input, user.id);
    return saved as unknown as Json;
  }

  // 2g. Project management board reports: /api/repositories/:id/board/reports[/roadmap|/:periodKey[/rollover|/start|/sync-inherited]]
  const reportBaseMatch = /^\/api\/repositories\/([^/]+)\/board\/reports(?:\/([^/]+)(?:\/(rollover|start|sync-inherited))?)?$/.exec(url.pathname);
  if (reportBaseMatch) {
    const repoId = reportBaseMatch[1]!;
    const rawSegment = reportBaseMatch[2];
    const subAction = reportBaseMatch[3];
    repository(store, user, repoId);

    const resolveActivePath = async (): Promise<string | null> => {
      if (!boards) return null;
      try {
        return (await resolveRepositoryBoardLocation(store, boards.directory, repoId))?.activePath ?? null;
      } catch {
        return null;
      }
    };

    if (!rawSegment) {
      if (method !== 'GET') return fail(405, 'method_not_allowed');
      const periodParam = url.searchParams.get('period') || undefined;
      const activePath = await resolveActivePath();
      const canConfigure = canConfigureRepository(user, repoId);
      const [bundle, live, availableWidgets] = await Promise.all([
        readBoardReportBundle(store, repoId, periodParam, { includeDrafts: canConfigure }),
        boardStatus(store, repoId),
        listAvailableBoardWidgets(store, repoId, activePath),
      ]);
      return {
        schedule: bundle.schedule as unknown as Json,
        settings: bundle.settings as unknown as Json,
        periods: bundle.periods as unknown as Json,
        selected_period_key: bundle.selected_period_key,
        draft_period_key: bundle.draft_period_key,
        ...(bundle.requested_period_missing ? { requested_period_missing: true } : {}),
        report: bundle.report as unknown as Json,
        previous_cycle: bundle.previous_cycle as unknown as Json,
        available_widgets: availableWidgets as unknown as Json,
        board_url: live.url ? `${live.url}#management` : null,
        board_enabled: live.enabled,
        can_configure: canConfigure,
        limits: BOARD_REPORT_LIMITS as unknown as Json,
      };
    }

    let segment: string;
    try { segment = decodeURIComponent(rawSegment).trim(); } catch { return fail(400, 'invalid_board_report_period_key'); }

    if (segment === 'roadmap' && !subAction) {
      if (method !== 'PUT') return fail(405, 'method_not_allowed');
      await assertBoardScriptsAccess(store, user, repoId);
      const settings = await saveBoardReportRoadmap(store, repoId, input, user.id, { requireExpectedRevision: true });
      return { settings: settings as unknown as Json };
    }

    if (subAction === 'rollover') {
      if (method !== 'POST') return fail(405, 'method_not_allowed');
      await assertBoardScriptsAccess(store, user, repoId);
      const activePath = await resolveActivePath();
      const rolled = await rolloverBoardReportPeriod(store, repoId, segment, input, user.id, {
        activePath,
        boardDirectory: boards?.directory,
      });
      return rolled as unknown as Json;
    }

    if (subAction === 'start') {
      if (method !== 'POST') return fail(405, 'method_not_allowed');
      await assertBoardScriptsAccess(store, user, repoId);
      const activePath = await resolveActivePath();
      const started = await startBoardReportCycle(store, repoId, segment, input, user.id, {
        activePath,
        boardDirectory: boards?.directory,
      });
      return started as unknown as Json;
    }

    if (subAction === 'sync-inherited') {
      if (method !== 'POST') return fail(405, 'method_not_allowed');
      await assertBoardScriptsAccess(store, user, repoId);
      const synced = await syncBoardReportDraftInherited(store, repoId, segment, input, user.id);
      return synced as unknown as Json;
    }

    if (!subAction) {
      if (method === 'PUT') {
        await assertBoardScriptsAccess(store, user, repoId);
        const activePath = await resolveActivePath();
        const saved = await saveBoardReportPeriod(store, repoId, segment, input, user.id, {
          activePath,
          boardDirectory: boards?.directory,
        });
        return saved as unknown as Json;
      }
      if (method === 'DELETE') {
        await assertBoardScriptsAccess(store, user, repoId);
        fields(input, []);
        return await deleteBoardReportPeriod(store, repoId, segment, user.id, {
          boardDirectory: boards?.directory,
        }) as unknown as Json;
      }
      return fail(405, 'method_not_allowed');
    }

    return fail(404, 'not_found');
  }

  // 3. Project custom static-site tabs: /api/repositories/:id/board/extensions[/...]
  const extListMatch = /^\/api\/repositories\/([^/]+)\/board\/extensions$/.exec(url.pathname);
  if (extListMatch) {
    const repoId = extListMatch[1]!;
    repository(store, user, repoId);
    if (method === 'GET') {
      return {
        extensions: await listBoardExtensions(store, repoId) as unknown as Json,
        board_origin: boardOriginView(store) as unknown as Json,
        can_configure: canConfigureRepository(user, repoId),
        limits: BOARD_EXTENSION_LIMITS as unknown as Json,
      };
    }
    if (method === 'POST') {
      if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
      const created = await createBoardExtension(store, repoId, input, user.id, {
        isSuperAdmin: user.role === 'super_admin',
      });
      if (boards) await boards.syncManifestAndPruneExtension(repoId).catch(() => {});
      return { extension: created as unknown as Json };
    }
    return fail(405, 'method_not_allowed');
  }

  const extMatch = /^\/api\/repositories\/([^/]+)\/board\/extensions\/([^/]+)(?:\/(runs|editor-preview-session|apply-preview)(?:\/([^/]+))?)?$/.exec(url.pathname);
  if (!extMatch) return undefined;

  const repoId = extMatch[1]!;
  let slug: string;
  try { slug = decodeURIComponent(extMatch[2]!).trim().toLowerCase(); } catch { return fail(404, 'board_extension_not_found'); }
  const sub = extMatch[3];
  const subId = extMatch[4];
  repository(store, user, repoId);

  if (sub === 'editor-preview-session' && !subId) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    if (user.context) await assertHumanBoardAdminActor(store, user.context);
    if (!boards) return fail(503, 'board_service_unavailable');
    const consoleOrigin = runtime.consoleOrigin || fallbackPublicOrigin || url.origin;
    const session = await issueEditorPreviewSession(store, boards.directory, repoId, slug, input, {
      consoleOrigin,
      principalId: user.context?.principal_id ?? user.id,
    });
    return session as unknown as Json;
  }

  if (sub === 'apply-preview' && !subId) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    await assertBoardScriptsAccess(store, user, repoId);
    const applied = await applyBoardExtensionPreview(store, boards, user, repoId, slug, input);
    return applied as unknown as Json;
  }

  if (!sub) {
    if (method === 'GET') {
      const detail = await getBoardExtensionDetail(store, repoId, slug);
      if (!detail) return fail(404, 'board_extension_not_found');
      return {
        extension: detail as unknown as Json,
        board_origin: boardOriginView(store) as unknown as Json,
        can_configure: canConfigureRepository(user, repoId),
        limits: BOARD_EXTENSION_LIMITS as unknown as Json,
      };
    }
    if (method === 'PUT') {
      if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
      const updated = await updateBoardExtension(store, repoId, slug, input, user.id, {
        isSuperAdmin: user.role === 'super_admin',
      });
      if (boards && updated.metadataChanged) {
        await boards.syncManifestAndPruneExtension(repoId).catch(() => {});
      }
      return {
        extension: updated.detail as unknown as Json,
      };
    }
    if (method === 'DELETE') {
      if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
      fields(input, []);
      const deleted = await deleteBoardExtensionRecord(store, repoId, slug, user.id);
      if (boards) await boards.syncManifestAndPruneExtension(repoId, { removeSlug: deleted.slug }).catch(() => {});
      return deleted;
    }
    return fail(405, 'method_not_allowed');
  }

  if (sub === 'runs') {
    const row = await getBoardExtensionRow(store, repoId, slug);
    if (!row) return fail(404, 'board_extension_not_found');
    const extId = String(row.id);
    if (method === 'GET') {
      if (!subId) {
        const limit = Number(url.searchParams.get('limit') || 25);
        return {
          runs: await listBoardExtensionRuns(store, extId, Number.isFinite(limit) ? limit : 25) as unknown as Json,
        };
      }
      const run = await getBoardExtensionRun(store, extId, subId);
      if (!run) return fail(404, 'board_extension_run_not_found');
      return { run: run as unknown as Json };
    }
    if (method === 'POST' && !subId) {
      if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
      fields(input, ['mode', 'draft']);
      const mode: BoardExtensionRunMode = input.mode === undefined
        ? 'dry_run'
        : (input.mode === 'dry_run' || input.mode === 'publish' ? input.mode : fail(400, 'invalid_board_extension_run_mode', 'mode'));
      let draft: BoardExtensionDraftOverride | undefined;
      if (input.draft !== undefined) {
        if (mode !== 'dry_run') return fail(400, 'board_extension_draft_dry_run_only', 'draft');
        draft = await parseBoardExtensionDraftOverride(store, repoId, slug, input.draft, user.role === 'super_admin');
      }
      if (!boards) return fail(503, 'board_service_unavailable');
      store.audit(user.id, `repository.board.extension_${mode}_requested`, `${repoId}/${slug}`, repoId);
      const run = await boards.runExtension({
        repositoryId: repoId,
        slug,
        mode,
        triggerKind: 'manual',
        triggerRef: `user:${user.id}`,
        draft,
      });
      const freshDetail = await getBoardExtensionDetail(store, repoId, slug);
      return {
        run: run as unknown as Json,
        ...(freshDetail ? { extension: freshDetail as unknown as Json } : {}),
      };
    }
    return fail(405, 'method_not_allowed');
  }

  return fail(404, 'not_found');
}
