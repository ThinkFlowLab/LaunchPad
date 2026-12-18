import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Row, Store } from '../storage/database.js';
import type { ActorContext } from '../identity/authorization.js';
import type { ManagementService } from '../management/service.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, fields, object, randomId, type Json } from '../core/security.js';
import { oldSql } from '../db/old-sql.js';
import { oldRows } from '../tasks/repo/shape.js';
import { independentBoardOrigin, resolveBoardNow } from './state.js';
import { getBoardExtensionRow } from './extensions.js';
import { listBoardData } from './data.js';
import {
  BoardStagingSecurityError,
  runScanBoardDirectoryWorker,
} from './redaction-worker.js';
import {
  DEFAULT_MANAGED_BOARD_SLUG,
  defaultManagedBoardDocument,
  MANAGED_BOARD_LIMITS,
  validateManagedBoardDocument,
  validateManagedBoardSlug,
  walkManagedBoardBlocks,
  type ManagedBoardDocument,
} from './managed-schema.js';
import {
  applyManagedBoardPatch,
  parsePatchOperations,
  type ManagedBoardPatchPreview,
} from './managed-patch.js';
import {
  loadManagedBoardResolvedData,
  renderManagedBoardHtml,
  type ManagedBoardAiStepRuntimeStatus,
} from './managed-renderer.js';
import {
  enqueueManagedBoardAiStepTask,
  listManagedBoardAiStepStatuses,
  reconcileManagedBoardAiSteps,
  type TriggerManagedAiStepResult,
} from './managed-ai-steps.js';

export interface ManagedBoardManifestEntry {
  slug: string;
  title: string;
  enabled: boolean;
  sort_order: number;
  published: boolean;
  revision: number;
  published_revision: number | null;
  published_at: number | null;
  last_publish_status: string | null;
  last_publish_error: string | null;
  app_path: string;
}

export interface ManagedBoardRevisionItem {
  id: string;
  repository_id: string;
  revision: number;
  kind: 'publish' | 'snapshot' | 'restore';
  summary: string | null;
  created_by: string;
  created_at_ms: number;
  created_at: string;
}

export interface ManagedBoardStateView {
  exists: boolean;
  repository_id: string;
  repository_full_name: string;
  slug: string;
  title: string;
  enabled: boolean;
  sort_order: number;
  draft: ManagedBoardDocument;
  draft_revision: number;
  published: ManagedBoardDocument | null;
  published_revision: number | null;
  published_at: number | null;
  published_by: string | null;
  has_unpublished_changes: boolean;
  last_publish_status: string | null;
  last_publish_error: string | null;
  updated_by: string | null;
  updated_at: string | null;
  ai_step_statuses: ManagedBoardAiStepRuntimeStatus[];
  block_index: Array<{ id: string; type: string; title: string; breadcrumb: string }>;
  available_data_files: string[];
  resolved_data: Awaited<ReturnType<typeof loadManagedBoardResolvedData>>;
  public_url: string | null;
}

function collectRedactorValues(store: Store, repositoryId: string): string[] {
  const values = new Set<string>();
  for (const v of configuredRedactor(store).values) values.add(v);
  for (const v of configuredRedactor(store, repositoryId).values) values.add(v);
  return [...values];
}

async function readRepositoryFullName(store: Store, repositoryId: string): Promise<string> {
  const [repo] = await store.pg.sql`SELECT full_name FROM repositories WHERE id=${repositoryId}`;
  if (!repo) return fail(404, 'repository_not_found');
  return String(repo.full_name);
}

export async function readManagedBoardRow(store: Store, repositoryId: string): Promise<Row | undefined> {
  return await oldSql(store.pg).get(
    'SELECT * FROM public_board_managed WHERE repository_id=?',
    repositoryId,
  ) as Row | undefined;
}

function parseStoredDoc(raw: unknown, fallbackRepoFullName: string): ManagedBoardDocument {
  if (typeof raw === 'string' && raw.trim()) {
    try {
      return JSON.parse(raw) as ManagedBoardDocument;
    } catch { /* fall back */ }
  }
  return defaultManagedBoardDocument(fallbackRepoFullName);
}

export async function buildManagedBoardManifestEntry(
  store: Store,
  repositoryId: string,
  hasPublishedFiles: boolean,
): Promise<ManagedBoardManifestEntry | null> {
  const row = await readManagedBoardRow(store, repositoryId);
  if (!row || Number(row.enabled) !== 1) return null;
  return {
    slug: String(row.slug || DEFAULT_MANAGED_BOARD_SLUG),
    title: String(row.title || '项目公开看板'),
    enabled: true,
    sort_order: Number(row.sort_order ?? 0),
    published: hasPublishedFiles && Boolean(row.published_json),
    revision: Number(row.draft_revision ?? 1),
    published_revision: row.published_revision != null ? Number(row.published_revision) : null,
    published_at: row.published_at != null ? Number(row.published_at) : null,
    last_publish_status: row.last_publish_status ? String(row.last_publish_status) : null,
    last_publish_error: row.last_publish_error ? String(row.last_publish_error) : null,
    app_path: './managed/',
  };
}

export async function getManagedBoardView(
  store: Store,
  repositoryId: string,
  boardDirectory?: string | null,
): Promise<ManagedBoardStateView> {
  const fullName = await readRepositoryFullName(store, repositoryId);
  const row = await readManagedBoardRow(store, repositoryId);
  const exists = Boolean(row);
  const draft = row ? parseStoredDoc(row.draft_json, fullName) : defaultManagedBoardDocument(fullName);
  const published = row?.published_json ? parseStoredDoc(row.published_json, fullName) : null;
  const draftRevision = row ? Number(row.draft_revision ?? 1) : 1;
  const publishedRevision = row?.published_revision != null ? Number(row.published_revision) : null;

  const aiStepStatuses = await listManagedBoardAiStepStatuses(store, repositoryId, draft.ai_steps, boardDirectory);
  const resolvedData = await loadManagedBoardResolvedData(boardDirectory, repositoryId, draft, aiStepStatuses);

  const blockIndex: Array<{ id: string; type: string; title: string; breadcrumb: string }> = [];
  walkManagedBoardBlocks(draft.blocks, (_block, meta) => {
    blockIndex.push({ id: meta.id, type: meta.type, title: meta.title, breadcrumb: meta.breadcrumb });
  });

  let availableDataFiles: string[] = [];
  if (boardDirectory) {
    try {
      const listed = await listBoardData(boardDirectory, repositoryId, { limit: 100 });
      availableDataFiles = listed.files.map(f => f.path);
    } catch { /* ignore */ }
  }

  const origin = independentBoardOrigin(store);
  const slug = row ? String(row.slug || DEFAULT_MANAGED_BOARD_SLUG) : DEFAULT_MANAGED_BOARD_SLUG;
  const enabled = row ? Number(row.enabled) === 1 : true;
  const publicUrl = origin && enabled && published
    ? `${origin}/boards/${fullName.toLowerCase()}/#${encodeURIComponent(slug)}`
    : null;

  return {
    exists,
    repository_id: repositoryId,
    repository_full_name: fullName,
    slug,
    title: row ? String(row.title || draft.title) : draft.title,
    enabled,
    sort_order: row ? Number(row.sort_order ?? 0) : 0,
    draft,
    draft_revision: draftRevision,
    published,
    published_revision: publishedRevision,
    published_at: row?.published_at != null ? Number(row.published_at) : null,
    published_by: row?.published_by ? String(row.published_by) : null,
    has_unpublished_changes: !published || publishedRevision !== draftRevision,
    last_publish_status: row?.last_publish_status ? String(row.last_publish_status) : null,
    last_publish_error: row?.last_publish_error ? String(row.last_publish_error) : null,
    updated_by: row?.updated_by ? String(row.updated_by) : null,
    updated_at: row?.updated_at ? String(row.updated_at) : null,
    ai_step_statuses: aiStepStatuses,
    block_index: blockIndex,
    available_data_files: availableDataFiles,
    resolved_data: resolvedData,
    public_url: publicUrl,
  };
}

export async function saveManagedBoardDraft(
  store: Store,
  repositoryId: string,
  input: Json,
  actorId: string,
  options: {
    boardDirectory?: string | null;
    actorContext?: ActorContext;
    management?: ManagementService;
  } = {},
): Promise<ManagedBoardStateView> {
  fields(input, ['expected_revision', 'slug', 'title', 'enabled', 'sort_order', 'draft']);
  const expectedRevision = input.expected_revision;
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    return fail(400, 'expected_revision_required', 'expected_revision');
  }
  const fullName = await readRepositoryFullName(store, repositoryId);
  const redactorValues = collectRedactorValues(store, repositoryId);
  const validatedDoc = validateManagedBoardDocument(input.draft, { redactorValues });

  const slug = input.slug !== undefined ? validateManagedBoardSlug(input.slug, 'slug') : undefined;
  if (slug) {
    const conflictExt = await getBoardExtensionRow(store, repositoryId, slug);
    if (conflictExt) {
      return fail(409, 'managed_board_slug_conflict', 'slug', { slug });
    }
  }
  const enabled = input.enabled === undefined ? undefined : Boolean(input.enabled);
  const sortOrder = input.sort_order === undefined
    ? undefined
    : (typeof input.sort_order === 'number' && Number.isSafeInteger(input.sort_order) && input.sort_order >= 0 && input.sort_order <= 10_000
      ? input.sort_order
      : fail(400, 'invalid_managed_board_field', 'sort_order'));

  const title = input.title !== undefined
    ? (typeof input.title === 'string' && input.title.trim() && input.title.trim().length <= 64 && !/[\x00-\x1f\x7f]/.test(input.title.trim())
      ? input.title.trim()
      : fail(400, 'invalid_managed_board_field', 'title'))
    : validatedDoc.title.slice(0, 64);

  const nowIso = new Date().toISOString();
  await store.pg.transaction(async sql => {
    const [repo] = await sql`SELECT id FROM repositories WHERE id=${repositoryId} FOR NO KEY UPDATE`;
    if (!repo) return fail(404, 'repository_not_found');
    const [current] = oldRows(await sql`SELECT * FROM public_board_managed WHERE repository_id=${repositoryId} FOR UPDATE`) as Row[];
    const curRevision = current ? Number(current.draft_revision ?? 1) : 1;
    if (curRevision !== expectedRevision) {
      return fail(409, 'board_revision_conflict', 'expected_revision', {
        expected_revision: expectedRevision,
        current_revision: curRevision,
      });
    }
    const nextRevision = curRevision + 1;
    const nextSlug = slug ?? (current ? String(current.slug) : DEFAULT_MANAGED_BOARD_SLUG);
    const nextEnabled = enabled !== undefined ? (enabled ? 1 : 0) : (current ? Number(current.enabled) : 1);
    const nextSortOrder = sortOrder ?? (current ? Number(current.sort_order) : 0);

    await sql`INSERT INTO public_board_managed
        (repository_id, slug, title, enabled, sort_order, draft_json, draft_revision, updated_by, created_at, updated_at)
       VALUES (${repositoryId}, ${nextSlug}, ${title}, ${nextEnabled}, ${nextSortOrder},
               ${JSON.stringify(validatedDoc)}, ${nextRevision}, ${actorId}, ${nowIso}, ${nowIso})
       ON CONFLICT (repository_id) DO UPDATE SET
         slug = excluded.slug,
         title = excluded.title,
         enabled = excluded.enabled,
         sort_order = excluded.sort_order,
         draft_json = excluded.draft_json,
         draft_revision = excluded.draft_revision,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`;
    store.audit(actorId, 'repository.board.managed_draft_saved', `${repositoryId}:rev:${nextRevision}`, repositoryId);
  });

  await reconcileManagedBoardAiSteps(store, repositoryId, validatedDoc, actorId, {
    actorContext: options.actorContext,
    management: options.management,
  });

  void fullName;
  return getManagedBoardView(store, repositoryId, options.boardDirectory);
}

/**
 * Pure read-only preview of a structured board patch (#120).
 * Validates base_revision, optional target_block_id existence and scope, schema, and fail-closed secret scan.
 * Writes NOTHING to PostgreSQL or disk.
 */
export async function previewManagedBoardPatch(
  store: Store,
  repositoryId: string,
  input: Json,
): Promise<ManagedBoardPatchPreview> {
  fields(input, ['base_revision', 'target_block_id', 'operations', 'summary']);
  const baseRevision = input.base_revision;
  if (typeof baseRevision !== 'number' || !Number.isSafeInteger(baseRevision) || baseRevision < 1) {
    return fail(400, 'expected_revision_required', 'base_revision');
  }
  const fullName = await readRepositoryFullName(store, repositoryId);
  const row = await readManagedBoardRow(store, repositoryId);
  const currentRevision = row ? Number(row.draft_revision ?? 1) : 1;
  if (currentRevision !== baseRevision) {
    return fail(409, 'board_revision_conflict', 'base_revision', {
      expected_revision: baseRevision,
      current_revision: currentRevision,
    });
  }
  const currentDoc = row ? parseStoredDoc(row.draft_json, fullName) : defaultManagedBoardDocument(fullName);
  const operations = parsePatchOperations(input.operations);
  const targetBlockId = typeof input.target_block_id === 'string' && input.target_block_id.trim()
    ? input.target_block_id.trim().toLowerCase()
    : null;
  const summary = typeof input.summary === 'string' ? input.summary : undefined;
  const redactorValues = collectRedactorValues(store, repositoryId);

  return applyManagedBoardPatch(currentDoc, operations, {
    projectId: repositoryId,
    baseRevision,
    targetBlockId,
    summary,
    redactorValues,
  });
}

/**
 * Atomically applies a user-confirmed patch to the managed board draft with optimistic locking (`expected_revision`)
 * and strict `target_block_id` scope enforcement (#120).
 */
export async function applyManagedBoardPatchConfirmed(
  store: Store,
  repositoryId: string,
  input: Json,
  actorId: string,
  options: {
    boardDirectory?: string | null;
    actorContext?: ActorContext;
    management?: ManagementService;
  } = {},
): Promise<{ board: ManagedBoardStateView; diff: ManagedBoardPatchPreview['diff']; summary: string }> {
  fields(input, ['expected_revision', 'target_block_id', 'operations', 'summary']);
  const expectedRevision = input.expected_revision;
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    return fail(400, 'expected_revision_required', 'expected_revision');
  }
  const fullName = await readRepositoryFullName(store, repositoryId);
  const operations = parsePatchOperations(input.operations);
  const targetBlockId = typeof input.target_block_id === 'string' && input.target_block_id.trim()
    ? input.target_block_id.trim().toLowerCase()
    : null;
  const summary = typeof input.summary === 'string' ? input.summary : undefined;
  const redactorValues = collectRedactorValues(store, repositoryId);
  const nowIso = new Date().toISOString();

  const applied = await store.pg.transaction(async sql => {
    const [repo] = await sql`SELECT id FROM repositories WHERE id=${repositoryId} FOR NO KEY UPDATE`;
    if (!repo) return fail(404, 'repository_not_found');
    const [current] = oldRows(await sql`SELECT * FROM public_board_managed WHERE repository_id=${repositoryId} FOR UPDATE`) as Row[];
    const curRevision = current ? Number(current.draft_revision ?? 1) : 1;
    if (curRevision !== expectedRevision) {
      return fail(409, 'board_revision_conflict', 'expected_revision', {
        expected_revision: expectedRevision,
        current_revision: curRevision,
      });
    }
    const currentDoc = current ? parseStoredDoc(current.draft_json, fullName) : defaultManagedBoardDocument(fullName);
    const preview = applyManagedBoardPatch(currentDoc, operations, {
      projectId: repositoryId,
      baseRevision: curRevision,
      targetBlockId,
      summary,
      redactorValues,
    });
    const nextRevision = curRevision + 1;
    const nextSlug = current ? String(current.slug) : DEFAULT_MANAGED_BOARD_SLUG;
    const nextEnabled = current ? Number(current.enabled) : 1;
    const nextSortOrder = current ? Number(current.sort_order) : 0;
    const nextTitle = preview.candidate_document.title.slice(0, 64);

    await sql`INSERT INTO public_board_managed
        (repository_id, slug, title, enabled, sort_order, draft_json, draft_revision, updated_by, created_at, updated_at)
       VALUES (${repositoryId}, ${nextSlug}, ${nextTitle}, ${nextEnabled}, ${nextSortOrder},
               ${JSON.stringify(preview.candidate_document)}, ${nextRevision}, ${actorId}, ${nowIso}, ${nowIso})
       ON CONFLICT (repository_id) DO UPDATE SET
         title = excluded.title,
         draft_json = excluded.draft_json,
         draft_revision = excluded.draft_revision,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`;
    store.audit(actorId, 'repository.board.managed_patch_applied', `${repositoryId}:rev:${nextRevision}`, repositoryId);
    return preview;
  });

  await reconcileManagedBoardAiSteps(store, repositoryId, applied.candidate_document, actorId, {
    actorContext: options.actorContext,
    management: options.management,
  });

  const board = await getManagedBoardView(store, repositoryId, options.boardDirectory);
  return { board, diff: applied.diff, summary: applied.summary };
}

/** Renders isolated sandbox preview HTML (zero `<script>` tags, fail-closed scanned). */
export async function renderManagedBoardSandboxPreview(
  store: Store,
  repositoryId: string,
  boardDirectory?: string | null,
  draftOverride?: unknown,
): Promise<{ html: string; revision: number }> {
  const fullName = await readRepositoryFullName(store, repositoryId);
  const redactorValues = collectRedactorValues(store, repositoryId);
  const row = await readManagedBoardRow(store, repositoryId);
  const revision = row ? Number(row.draft_revision ?? 1) : 1;
  const doc = draftOverride !== undefined
    ? validateManagedBoardDocument(draftOverride, { redactorValues })
    : (row ? parseStoredDoc(row.draft_json, fullName) : defaultManagedBoardDocument(fullName));

  const statuses = await listManagedBoardAiStepStatuses(store, repositoryId, doc.ai_steps, boardDirectory);
  const resolved = await loadManagedBoardResolvedData(boardDirectory, repositoryId, doc, statuses);
  const html = renderManagedBoardHtml(doc, resolved, {
    repoFullName: fullName,
    mode: 'sandbox',
    revision,
  });

  // Fail-closed scan on final rendered HTML even in sandbox preview!
  const tmpRoot = boardDirectory ? join(boardDirectory, '.tmp-preview') : resolve('.tmp');
  await mkdir(tmpRoot, { recursive: true });
  const stageDir = await mkdtemp(join(tmpRoot, 'mb-prev-'));
  try {
    await writeFile(join(stageDir, 'index.html'), html, 'utf8');
    await runScanBoardDirectoryWorker({
      directory: stageDir,
      redactorValues,
      validateJson: false,
    });
  } catch (err) {
    if (err instanceof BoardStagingSecurityError) {
      return fail(400, 'managed_board_secret_blocked', 'preview', { code: err.code, reason: err.reason });
    }
    throw err;
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }

  return { html, revision };
}

export async function listManagedBoardRevisions(
  store: Store,
  repositoryId: string,
  limit = 25,
): Promise<ManagedBoardRevisionItem[]> {
  await readRepositoryFullName(store, repositoryId);
  const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const rows = await oldSql(store.pg).all(
    `SELECT id, repository_id, revision, kind, summary, created_by, created_at_ms, created_at
       FROM public_board_managed_revisions
      WHERE repository_id=?
      ORDER BY created_at_ms DESC, id DESC
      LIMIT ?`,
    repositoryId,
    safeLimit,
  );
  return rows.map(r => ({
    id: String(r.id),
    repository_id: String(r.repository_id),
    revision: Number(r.revision),
    kind: (r.kind === 'restore' || r.kind === 'snapshot' ? r.kind : 'publish') as ManagedBoardRevisionItem['kind'],
    summary: r.summary ? String(r.summary) : null,
    created_by: String(r.created_by),
    created_at_ms: Number(r.created_at_ms),
    created_at: String(r.created_at),
  }));
}

export async function restoreManagedBoardRevision(
  store: Store,
  repositoryId: string,
  revisionId: string,
  expectedRevision: number,
  actorId: string,
  options: {
    boardDirectory?: string | null;
    actorContext?: ActorContext;
    management?: ManagementService;
  } = {},
): Promise<ManagedBoardStateView> {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    return fail(400, 'expected_revision_required', 'expected_revision');
  }
  const fullName = await readRepositoryFullName(store, repositoryId);
  const revRow = await oldSql(store.pg).get(
    'SELECT * FROM public_board_managed_revisions WHERE repository_id=? AND id=?',
    repositoryId,
    revisionId,
  ) as Row | undefined;
  if (!revRow) return fail(404, 'managed_board_revision_not_found');

  const redactorValues = collectRedactorValues(store, repositoryId);
  const restoredDoc = validateManagedBoardDocument(JSON.parse(String(revRow.document_json)), { redactorValues });
  const nowMs = resolveBoardNow(store);
  const nowIso = new Date(nowMs).toISOString();

  await store.pg.transaction(async sql => {
    const [current] = oldRows(await sql`SELECT * FROM public_board_managed WHERE repository_id=${repositoryId} FOR UPDATE`) as Row[];
    const curRevision = current ? Number(current.draft_revision ?? 1) : 1;
    if (curRevision !== expectedRevision) {
      return fail(409, 'board_revision_conflict', 'expected_revision', {
        expected_revision: expectedRevision,
        current_revision: curRevision,
      });
    }
    const nextRevision = curRevision + 1;
    await sql`UPDATE public_board_managed
       SET draft_json=${JSON.stringify(restoredDoc)},
           title=${restoredDoc.title.slice(0, 64)},
           draft_revision=${nextRevision},
           updated_by=${actorId},
           updated_at=${nowIso}
       WHERE repository_id=${repositoryId}`;
    const histId = `mbr_${randomId().slice(0, 16)}`;
    await sql`INSERT INTO public_board_managed_revisions
        (id, repository_id, revision, kind, document_json, summary, created_by, created_at_ms, created_at)
       VALUES (${histId}, ${repositoryId}, ${nextRevision}, 'restore', ${JSON.stringify(restoredDoc)},
               ${`从历史版本 v${revRow.revision} 恢复为草稿`}, ${actorId}, ${nowMs}, ${nowIso})`;
    store.audit(actorId, 'repository.board.managed_restored', `${repositoryId}:from:${revisionId}`, repositoryId);
  });

  await reconcileManagedBoardAiSteps(store, repositoryId, restoredDoc, actorId, {
    actorContext: options.actorContext,
    management: options.management,
  });

  void fullName;
  return getManagedBoardView(store, repositoryId, options.boardDirectory);
}

/**
 * Generates deterministic published static files (`index.html` + `board-data.json`) for a managed board
 * into a staging directory and validates them off-main-thread fail-closed via `runScanBoardDirectoryWorker`.
 */
export async function buildManagedBoardStaticStage(
  store: Store,
  repositoryId: string,
  boardDirectory: string,
  doc: ManagedBoardDocument,
  revision: number,
): Promise<{ stageDir: string; fullName: string; redactorValues: string[] }> {
  const fullName = await readRepositoryFullName(store, repositoryId);
  const redactorValues = collectRedactorValues(store, repositoryId);
  // Validate schema + strings before rendering.
  const cleanDoc = validateManagedBoardDocument(doc, { redactorValues });
  const statuses = await listManagedBoardAiStepStatuses(store, repositoryId, cleanDoc.ai_steps, boardDirectory);
  const nowMs = resolveBoardNow(store);
  const resolved = await loadManagedBoardResolvedData(boardDirectory, repositoryId, cleanDoc, statuses, nowMs);
  const html = renderManagedBoardHtml(cleanDoc, resolved, {
    repoFullName: fullName,
    mode: 'published',
    revision,
  });

  const tmpRoot = join(boardDirectory, '.tmp-managed');
  await mkdir(tmpRoot, { recursive: true });
  const stageDir = await mkdtemp(join(tmpRoot, `mb-${repositoryId}-`));
  try {
    await writeFile(join(stageDir, 'index.html'), html, 'utf8');
    await writeFile(
      join(stageDir, 'board-meta.json'),
      JSON.stringify({
        schema: cleanDoc.schema,
        repository: fullName,
        title: cleanDoc.title,
        revision,
        rendered_at: resolved.renderedAtIso,
        ai_steps: statuses.map(s => ({
          step_id: s.step_id,
          name: s.name,
          status: s.status,
          last_success_at: s.last_success_at,
          data_updated_at: s.data_updated_at,
        })),
      }),
      'utf8',
    );
    await runScanBoardDirectoryWorker({
      directory: stageDir,
      redactorValues,
      validateJson: true,
    });
    return { stageDir, fullName, redactorValues };
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export async function recordManagedBoardPublished(
  store: Store,
  repositoryId: string,
  doc: ManagedBoardDocument,
  revision: number,
  actorId: string,
  options: { summary?: string; nowMs?: number } = {},
): Promise<void> {
  const nowMs = options.nowMs ?? resolveBoardNow(store);
  const nowIso = new Date(nowMs).toISOString();
  const docJson = JSON.stringify(doc);
  const histId = `mbr_${randomId().slice(0, 16)}`;

  await store.pg.transaction(async sql => {
    const [existing] = await sql`SELECT repository_id FROM public_board_managed WHERE repository_id=${repositoryId}`;
    if (!existing) {
      await sql`INSERT INTO public_board_managed
          (repository_id, slug, title, enabled, sort_order, draft_json, draft_revision,
           published_json, published_revision, published_at, published_by,
           last_publish_status, last_publish_error, updated_by, created_at, updated_at)
         VALUES (${repositoryId}, ${DEFAULT_MANAGED_BOARD_SLUG}, ${doc.title.slice(0, 64)}, 1, 0,
                 ${docJson}, ${revision}, ${docJson}, ${revision}, ${nowMs}, ${actorId},
                 'succeeded', NULL, ${actorId}, ${nowIso}, ${nowIso})`;
    } else {
      await sql`UPDATE public_board_managed
         SET published_json = ${docJson},
             published_revision = ${revision},
             published_at = ${nowMs},
             published_by = ${actorId},
             last_publish_status = 'succeeded',
             last_publish_error = NULL,
             updated_at = ${nowIso}
         WHERE repository_id = ${repositoryId}`;
    }
    await sql`INSERT INTO public_board_managed_revisions
        (id, repository_id, revision, kind, document_json, summary, created_by, created_at_ms, created_at)
       VALUES (${histId}, ${repositoryId}, ${revision}, 'publish', ${docJson},
               ${options.summary || `发布版本 v${revision}`}, ${actorId}, ${nowMs}, ${nowIso})`;
    await sql`DELETE FROM public_board_managed_revisions
       WHERE repository_id = ${repositoryId}
         AND id NOT IN (
           SELECT id FROM public_board_managed_revisions
            WHERE repository_id = ${repositoryId}
            ORDER BY created_at_ms DESC, id DESC
            LIMIT ${MANAGED_BOARD_LIMITS.max_revisions_retained}
         )`;
    store.audit(actorId, 'repository.board.managed_published', `${repositoryId}:rev:${revision}`, repositoryId);
  });
}

export async function recordManagedBoardPublishFailure(
  store: Store,
  repositoryId: string,
  status: 'failed' | 'rejected',
  errorCode: string,
): Promise<void> {
  await store.pg.sql`UPDATE public_board_managed
     SET last_publish_status = ${status},
         last_publish_error = ${errorCode},
         updated_at = ${new Date().toISOString()}
     WHERE repository_id = ${repositoryId}`;
}

export async function runManagedBoardAiStepManual(
  store: Store,
  repositoryId: string,
  stepId: string,
  options: {
    actorId: string;
    principalId: string;
    tenantId: string;
    wakeEngine?: () => void;
  },
): Promise<TriggerManagedAiStepResult> {
  const fullName = await readRepositoryFullName(store, repositoryId);
  const row = await readManagedBoardRow(store, repositoryId);
  const doc = row ? parseStoredDoc(row.draft_json, fullName) : defaultManagedBoardDocument(fullName);
  const normalizedId = stepId.trim().toLowerCase();
  const step = doc.ai_steps.find(s => s.id === normalizedId);
  if (!step) return fail(404, 'managed_ai_step_not_found', 'step_id');
  return enqueueManagedBoardAiStepTask(store, repositoryId, step, doc, {
    actorId: options.actorId,
    principalId: options.principalId,
    tenantId: options.tenantId,
    source: 'manual',
    wakeEngine: options.wakeEngine,
  });
}

export function objectOrEmpty(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? object(value) : {};
}
