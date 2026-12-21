import { createHash } from 'node:crypto';
import type { Store } from '../storage/database.js';
import type { Manager } from '../projects/service.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, fields, HttpError, text, type Json } from '../core/security.js';
import { ephemeralNoteArtifact } from '../../runner/note-path.mjs';
import {
  isPhysicalNoteId,
  knowledgePath,
  projectNoteVersions,
  readProjectNote,
  searchProjectNotes,
  stripNotesPrefix,
} from './project.js';
import { migrateLegacyProjectMemories } from './migration.js';
import {
  assistantHome,
  isMemorySubpath,
  normalizeAssistantMemoryPath,
  type AssistantComputer,
  type AssistantHomes,
} from '../service-roles/assistant-computers.js';
import type { ConsolidationFileChange } from './consolidation-storage.js';

const ASSISTANT_READ_LIMIT = 1024 * 1024;
const MAX_NOTE_CONTENT_BYTES = 256 * 1024;
const DEFAULT_RECORD_CHARS = 16_000;
const MAX_RECORD_CHARS = 64_000;
const SENSITIVE_HOME_READ = /(^|\/)(?:\.env(?:\.[^/]*)?|\.git|\.ssh|\.aws|credentials(?:\.(?!ts$|tsx$|js$|mjs$|cjs$|jsx$|py$|md$|mdx$|html$|css$|scss$|vue$|svelte$|rs$|go$|java$|kt$|rb$|php$|sh$)[^/]*)?|id_(?:rsa|ed25519)|[^/]+\.(?:pem|key))(?:\/|$)/i;

export interface ConsolidationMutationTracker {
  recordChanged(entry: ConsolidationFileChange): void;
  recordDeleted(entry: ConsolidationFileChange): void;
  changed(): ConsolidationFileChange[];
  deleted(): ConsolidationFileChange[];
}

export interface ConsolidationStagingHandle {
  hasPending(): boolean;
  pendingCount(): number;
  commit(): Promise<void>;
}

export interface AssistantHomeAccessor {
  homes: AssistantHomes;
  ownerId: string;
  generation: number;
  directory: string;
  mode: 'rw' | 'ro';
  computer?: AssistantComputer;
}

interface LiveProjectFile {
  id: string;
  path: string;
  name: string;
  directory: string;
  revision: number;
  deleted: boolean;
  bytes: number;
  binary?: boolean;
  actor?: string | null;
  created_at?: string | null;
}

interface LiveProjectTree {
  files: LiveProjectFile[];
  directories: string[];
  quarantined: any[];
  revision: number;
}

interface ObservedProjectBase {
  id: string;
  path: string;
  revision: number;
  deleted: boolean;
}

interface StagedProjectEntry {
  key: string;
  isNew: boolean;
  base: ObservedProjectBase | null;
  baseBytes: number;
  baseBinary: boolean;
  path: string;
  stagedRevision: number;
  content?: string;
  contentDirty: boolean;
  moved: boolean;
  deleted: boolean;
  updatedAt: string;
}

type AppliedProjectRollback =
  | { kind: 'create'; id: string; path: string; afterRevision: number }
  | { kind: 'update'; id: string; path: string; beforeRevision: number; beforeDeleted: boolean; afterRevision: number }
  | { kind: 'delete'; id: string; path: string; beforeRevision: number; afterRevision: number }
  | { kind: 'move'; id: string; fromPath: string; toPath: string; beforeRevision: number; afterRevision: number };

function splitRelPath(rel: string): { directory: string; name: string } {
  const idx = rel.lastIndexOf('/');
  return idx < 0 ? { directory: '', name: rel } : { directory: rel.slice(0, idx), name: rel.slice(idx + 1) };
}

function ancestorDirs(rel: string): string[] {
  const parts = rel.split('/');
  const dirs: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    dirs.push(parts.slice(0, i).join('/'));
  }
  return dirs;
}

function makePreview(content: string | null, needle: string, terms: string[]): string | null {
  if (typeof content !== 'string') return null;
  const flat = content.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  let pos = -1;
  if (needle) {
    const lower = flat.toLowerCase();
    pos = lower.indexOf(needle);
    if (pos < 0) {
      for (const term of terms) {
        const at = lower.indexOf(term);
        if (at >= 0 && (pos < 0 || at < pos)) pos = at;
      }
    }
  }
  const maxLen = 240;
  if (pos <= 40) return flat.length > maxLen ? flat.slice(0, maxLen).trimEnd() + '…' : flat;
  const start = Math.max(0, pos - 60);
  const slice = flat.slice(start, start + maxLen);
  return (start > 0 ? '…' : '') + slice.trim() + (start + maxLen < flat.length ? '…' : '');
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function readHomeRelative(value: unknown, defaultPath = '~/memory'): string | null {
  const raw = value === undefined ? defaultPath : typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > 1024 || raw.includes('\0') || raw.includes('\\')) fail(400, 'invalid_path');
  let rel: string;
  if (raw === '~' || raw === assistantHome) return null;
  if (raw.startsWith('~/')) rel = raw.slice(2);
  else if (raw.startsWith(assistantHome + '/')) rel = raw.slice(assistantHome.length + 1);
  else if (raw.startsWith('/')) return fail(400, 'invalid_path');
  else rel = raw;
  const parts = rel.split('/').filter(p => p && p !== '.');
  if (parts.some(p => p === '..') || parts.length > 64) fail(400, 'invalid_path');
  return parts.length ? parts.join('/') : null;
}

/**
 * In-memory staging overlay for project memory consolidation (`../notes/`).
 * - Buffers every create/update/move/delete until `commit()` is invoked on `finish_consolidation`.
 * - Provides read-your-own-writes visibility to list/search/read/versions during the pass.
 * - Rejects ephemeral task artifacts on create/update/move while allowing read/delete of legacy files.
 * - Verifies optimistic concurrency revisions against live `manager/file-tree` before committing and
 *   performs compensating rollback if a mid-commit race or transient manager failure occurs.
 */
export class ProjectNotesStaging implements ConsolidationStagingHandle {
  private migrated = false;
  private seq = 0;
  private committed = false;
  private readonly entries = new Map<string, StagedProjectEntry>();
  private readonly observedBase = new Map<string, ObservedProjectBase>();
  private readonly actorTag: string;
  private readonly rollbackActorTag: string;

  constructor(
    private readonly deps: {
      store: Store;
      manager: Manager;
      repositoryId: string;
      runId: string;
      guard: () => Promise<void>;
      mutations: ConsolidationMutationTracker;
    },
  ) {
    this.actorTag = `system:memory-consolidation:${deps.runId}`;
    this.rollbackActorTag = `system:memory-consolidation:${deps.runId}:rollback`;
  }

  private redactor() {
    return configuredRedactor(this.deps.store);
  }

  private async ensureMigrated(): Promise<void> {
    if (this.migrated) return;
    await migrateLegacyProjectMemories(this.deps.store, this.deps.manager, this.deps.repositoryId);
    this.migrated = true;
  }

  private async fetchLiveTree(): Promise<LiveProjectTree> {
    await this.ensureMigrated();
    const raw = await this.deps.manager.call(
      'GET',
      `/v1/projects/${this.deps.repositoryId}/file-tree?directory=&query=&include_deleted=1&deleted_only=0&recursive=1&preview=0`,
    );
    const files: LiveProjectFile[] = (Array.isArray(raw?.files) ? raw.files : []).map((f: any) => {
      const path = String(f.path ?? '');
      const loc = splitRelPath(path);
      return {
        id: String(f.id),
        path,
        name: String(f.name ?? loc.name),
        directory: String(f.directory ?? loc.directory),
        revision: Number(f.revision ?? 1),
        deleted: Boolean(f.deleted),
        bytes: Number(f.bytes ?? 0),
        ...(f.binary ? { binary: true } : {}),
        actor: f.actor ?? null,
        created_at: f.created_at ?? null,
      };
    });
    return {
      files,
      directories: Array.isArray(raw?.directories) ? raw.directories.map(String) : [''],
      quarantined: Array.isArray(raw?.quarantined) ? raw.quarantined : [],
      revision: Number(raw?.revision ?? 0),
    };
  }

  private effectivePending(): StagedProjectEntry[] {
    if (this.committed) return [];
    const out: StagedProjectEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.isNew && entry.deleted) continue;
      if (!entry.isNew && !entry.deleted && !entry.moved && !entry.contentDirty) continue;
      out.push(entry);
    }
    return out;
  }

  hasPending(): boolean {
    return this.effectivePending().length > 0;
  }

  pendingCount(): number {
    return this.effectivePending().length;
  }

  private resolveInOverlay(
    idOrPath: string,
    live: LiveProjectTree,
  ): { kind: 'staged'; entry: StagedProjectEntry } | { kind: 'live'; file: LiveProjectFile } | null {
    const direct = this.entries.get(idOrPath);
    if (direct && !(direct.isNew && direct.deleted)) return { kind: 'staged', entry: direct };
    if (isPhysicalNoteId(idOrPath)) {
      const found = live.files.find(f => f.id === idOrPath);
      if (!found) return null;
      const staged = this.entries.get(found.id);
      return staged ? { kind: 'staged', entry: staged } : { kind: 'live', file: found };
    }
    const rel = knowledgePath(stripNotesPrefix(idOrPath.trim()));
    for (const entry of this.entries.values()) {
      if (entry.isNew && entry.deleted) continue;
      if (entry.path === rel) return { kind: 'staged', entry };
    }
    const found = live.files.find(f => f.path === rel && !this.entries.has(f.id));
    return found ? { kind: 'live', file: found } : null;
  }

  private assertNotDrifted(live: LiveProjectFile): void {
    const obs = this.observedBase.get(live.id);
    if (obs && (obs.revision !== live.revision || obs.path !== live.path || obs.deleted !== live.deleted)) {
      fail(409, 'note_revision_changed', undefined, {
        path: live.path,
        expected_revision: obs.revision,
        current_revision: live.revision,
      });
    }
  }

  async list(args: Json): Promise<Json> {
    fields(args, ['directory', 'include_deleted', 'recursive']);
    const dir = typeof args.directory === 'string' && args.directory.trim()
      ? knowledgePath(stripNotesPrefix(args.directory.trim()))
      : '';
    const includeDeleted = args.include_deleted === true;
    const recursive = args.recursive !== false;
    const live = await this.fetchLiveTree();
    await this.deps.guard();

    for (const f of live.files) {
      if (!this.entries.has(f.id)) {
        this.observedBase.set(f.id, { id: f.id, path: f.path, revision: f.revision, deleted: f.deleted });
      }
    }

    const directories = new Set<string>(live.directories.length ? live.directories : ['']);
    const merged: Json[] = [];
    for (const f of live.files) {
      if (this.entries.has(f.id)) continue;
      merged.push({
        id: f.id,
        path: f.path,
        name: f.name,
        directory: f.directory,
        revision: f.revision,
        deleted: f.deleted,
        bytes: f.bytes,
        actor: f.actor ?? null,
        created_at: f.created_at ?? null,
        readonly: false,
        can_edit: !f.binary,
        ...(f.binary ? { binary: true } : {}),
      });
    }
    for (const entry of this.entries.values()) {
      if (entry.isNew && entry.deleted) continue;
      if (!entry.deleted) {
        for (const anc of ancestorDirs(entry.path)) directories.add(anc);
      }
      const loc = splitRelPath(entry.path);
      merged.push({
        id: entry.key,
        path: entry.path,
        name: loc.name,
        directory: loc.directory,
        revision: entry.stagedRevision,
        deleted: entry.deleted,
        bytes: entry.deleted ? 0 : entry.contentDirty ? Buffer.byteLength(entry.content ?? '', 'utf8') : entry.baseBytes,
        actor: this.actorTag,
        created_at: entry.updatedAt,
        readonly: false,
        can_edit: !entry.baseBinary,
        staged: true,
      });
    }

    if (!directories.has(dir)) fail(404, 'directory_not_found');

    const filtered = merged.filter(f => {
      if (!includeDeleted && f.deleted) return false;
      const fPath = String(f.path);
      const fDir = String(f.directory);
      if (dir) {
        if (recursive) return fPath.startsWith(dir + '/');
        return fDir === dir;
      }
      return recursive ? true : fDir === '';
    });
    filtered.sort((a, b) => String(a.path).localeCompare(String(b.path)));
    return {
      directory: dir,
      directories: [...directories].sort((a, b) => a.localeCompare(b)),
      files: filtered,
      quarantined: live.quarantined,
      revision: live.revision,
      search_scope: recursive ? 'all_directories' : 'directory',
      scan_limited: false,
    };
  }

  async search(args: Json): Promise<Json> {
    fields(args, ['query', 'path', 'offset', 'limit']);
    await this.ensureMigrated();
    const query = String(args.query ?? '');
    const pathPrefix = typeof args.path === 'string' ? stripNotesPrefix(args.path) : '';
    const offset = args.offset === undefined ? 0 : Number(args.offset);
    const limit = args.limit === undefined ? 10 : Number(args.limit);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50 || query.length > 200) {
      fail(400, 'invalid_memory_query');
    }
    if (!this.entries.size) {
      const result = await searchProjectNotes(this.deps.manager, this.deps.repositoryId, query, {
        path: typeof args.path === 'string' ? args.path : undefined,
        offset,
        limit,
      });
      await this.deps.guard();
      return result as unknown as Json;
    }

    const tree = await this.deps.manager.call(
      'GET',
      `/v1/projects/${this.deps.repositoryId}/file-tree?` + new URLSearchParams({
        directory: '',
        query: query.slice(0, 200),
        include_deleted: '0',
        deleted_only: '0',
        recursive: '1',
        preview: '1',
      }),
    );
    await this.deps.guard();
    const needle = query.trim().toLowerCase();
    const terms = needle ? needle.split(/\s+/).filter(Boolean).slice(0, 8) : [];
    const items: Json[] = [];
    for (const f of Array.isArray(tree?.files) ? tree.files : []) {
      if (this.entries.has(String(f.id))) continue;
      if (pathPrefix && !String(f.path || '').startsWith(pathPrefix)) continue;
      items.push({
        id: f.id,
        path: f.path,
        name: f.name,
        directory: f.directory ?? '',
        revision: f.revision,
        bytes: f.bytes ?? 0,
        actor: f.actor ?? null,
        created_at: f.created_at ?? null,
        preview: typeof f.preview === 'string' ? f.preview : null,
        ...(f.match_in ? { match_in: f.match_in } : {}),
        ...(f.binary ? { binary: true } : {}),
      });
    }

    for (const entry of this.entries.values()) {
      if (entry.deleted) continue;
      if (pathPrefix && !entry.path.startsWith(pathPrefix)) continue;
      let content: string | null = null;
      if (entry.contentDirty) {
        content = entry.content ?? '';
      } else if (!entry.isNew && !entry.baseBinary && entry.base) {
        try {
          const liveRead = await readProjectNote(this.deps.manager, this.deps.repositoryId, entry.base.id, entry.base.revision);
          content = typeof liveRead?.content === 'string' ? liveRead.content : null;
        } catch {
          content = null;
        }
      }
      const pathLower = entry.path.toLowerCase();
      let matchIn: 'path' | 'content' | 'both' | undefined;
      if (needle) {
        const pathMatch = pathLower.includes(needle) || (terms.length > 1 && terms.every(t => pathLower.includes(t)));
        const contentLower = content ? content.toLowerCase() : '';
        const contentMatch = Boolean(content) && (
          contentLower.includes(needle) || (terms.length > 1 && terms.every(t => pathLower.includes(t) || contentLower.includes(t)))
        );
        if (!pathMatch && !contentMatch) continue;
        matchIn = pathMatch && contentMatch ? 'both' : contentMatch ? 'content' : 'path';
      }
      const loc = splitRelPath(entry.path);
      items.push({
        id: entry.key,
        path: entry.path,
        name: loc.name,
        directory: loc.directory,
        revision: entry.stagedRevision,
        bytes: content !== null ? Buffer.byteLength(content, 'utf8') : entry.baseBytes,
        actor: this.actorTag,
        created_at: entry.updatedAt,
        preview: makePreview(content, needle, terms),
        ...(matchIn ? { match_in: matchIn } : {}),
        staged: true,
      });
    }

    items.sort((a, b) => String(a.path).localeCompare(String(b.path)));
    const slice = items.slice(offset, offset + limit);
    return {
      items: slice,
      total: items.length,
      next_offset: offset + slice.length < items.length ? offset + slice.length : null,
      search_scope: tree?.search_scope ?? 'all_directories',
      scan_limited: Boolean(tree?.scan_limited),
    };
  }

  async read(args: Json): Promise<Json> {
    fields(args, ['id', 'revision', 'offset', 'limit']);
    const offset = args.offset === undefined ? 0 : Number(args.offset);
    const limit = args.limit === undefined ? DEFAULT_RECORD_CHARS : Number(args.limit);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECORD_CHARS) {
      return { error: 'invalid_memory_offset' };
    }
    const reqRev = args.revision === undefined ? undefined : Number(args.revision);
    if (reqRev !== undefined && (!Number.isSafeInteger(reqRev) || reqRev < 1)) {
      return { error: 'invalid_note_revision' };
    }
    const target = text(args.id, 500);
    const live = await this.fetchLiveTree();
    await this.deps.guard();
    const resolved = this.resolveInOverlay(target, live);
    if (!resolved) return fail(404, 'note_not_found');

    if (resolved.kind === 'staged') {
      const entry = resolved.entry;
      if (reqRev !== undefined && reqRev !== entry.stagedRevision) {
        if (!entry.isNew && entry.base && reqRev <= entry.base.revision) {
          const hist = await readProjectNote(this.deps.manager, this.deps.repositoryId, entry.base.id, reqRev);
          await this.deps.guard();
          if (hist?.binary || hist?.availability === 'unsupported_format') {
            return { id: entry.key, path: entry.path, revision: Number(hist.revision ?? reqRev), availability: 'unsupported_format' };
          }
          const body = this.redactor().text(String(hist?.content ?? ''));
          return {
            id: entry.key,
            path: entry.path,
            name: splitRelPath(entry.path).name,
            revision: Number(hist.revision ?? reqRev),
            current_revision: entry.stagedRevision,
            deleted: Boolean(hist.deleted),
            historical: true,
            body: body.slice(offset, offset + limit),
            offset,
            next_offset: offset + limit < body.length ? offset + limit : null,
            total_characters: body.length,
          };
        }
        fail(404, 'note_not_found');
      }
      if (entry.deleted) {
        return {
          id: entry.key,
          path: entry.path,
          name: splitRelPath(entry.path).name,
          revision: entry.stagedRevision,
          current_revision: entry.stagedRevision,
          deleted: true,
          historical: false,
          body: '',
          offset,
          next_offset: null,
          total_characters: 0,
          staged: true,
        };
      }
      if (entry.contentDirty) {
        const body = this.redactor().text(String(entry.content ?? ''));
        return {
          id: entry.key,
          path: entry.path,
          name: splitRelPath(entry.path).name,
          revision: entry.stagedRevision,
          current_revision: entry.stagedRevision,
          deleted: false,
          historical: false,
          body: body.slice(offset, offset + limit),
          offset,
          next_offset: offset + limit < body.length ? offset + limit : null,
          total_characters: body.length,
          staged: true,
        };
      }
      // Moved without content modification: read base content from live manager.
      const baseData = await readProjectNote(this.deps.manager, this.deps.repositoryId, entry.base!.id, entry.base!.revision);
      await this.deps.guard();
      if (baseData?.binary || baseData?.availability === 'unsupported_format') {
        return { id: entry.key, path: entry.path, revision: entry.stagedRevision, availability: 'unsupported_format', staged: true };
      }
      const body = this.redactor().text(String(baseData?.content ?? ''));
      return {
        id: entry.key,
        path: entry.path,
        name: splitRelPath(entry.path).name,
        revision: entry.stagedRevision,
        current_revision: entry.stagedRevision,
        deleted: false,
        historical: false,
        body: body.slice(offset, offset + limit),
        offset,
        next_offset: offset + limit < body.length ? offset + limit : null,
        total_characters: body.length,
        staged: true,
      };
    }

    const fileData = await readProjectNote(this.deps.manager, this.deps.repositoryId, resolved.file.id, reqRev);
    await this.deps.guard();
    this.observedBase.set(resolved.file.id, {
      id: resolved.file.id,
      path: String(fileData?.path ?? resolved.file.path),
      revision: Number(fileData?.current_revision ?? fileData?.revision ?? resolved.file.revision),
      deleted: Boolean(fileData?.current_deleted ?? fileData?.deleted ?? resolved.file.deleted),
    });
    if (fileData?.binary || fileData?.availability === 'unsupported_format') {
      return { id: fileData.id, path: fileData.path, revision: Number(fileData.revision ?? 1), availability: 'unsupported_format' };
    }
    const body = this.redactor().text(String(fileData?.content ?? ''));
    return {
      id: fileData.id,
      path: fileData.path,
      name: fileData.name,
      revision: Number(fileData.revision ?? 1),
      current_revision: Number(fileData.current_revision ?? fileData.revision ?? 1),
      deleted: Boolean(fileData.deleted),
      historical: Boolean(fileData.historical),
      body: body.slice(offset, offset + limit),
      offset,
      next_offset: offset + limit < body.length ? offset + limit : null,
      total_characters: body.length,
    };
  }

  async versions(args: Json): Promise<Json> {
    fields(args, ['id']);
    const target = text(args.id, 500);
    const live = await this.fetchLiveTree();
    await this.deps.guard();
    const resolved = this.resolveInOverlay(target, live);
    if (!resolved) return fail(404, 'note_not_found');
    if (resolved.kind === 'staged' && resolved.entry.isNew) {
      return {
        id: resolved.entry.key,
        path: resolved.entry.path,
        versions: [],
        current_revision: resolved.entry.stagedRevision,
        staged: true,
      };
    }
    const physId = resolved.kind === 'staged' ? resolved.entry.base!.id : resolved.file.id;
    const versions = await projectNoteVersions(this.deps.manager, this.deps.repositoryId, physId);
    await this.deps.guard();
    return versions;
  }

  async save(args: Json): Promise<Json> {
    fields(args, ['path', 'id', 'content', 'expected_revision']);
    if (typeof args.content !== 'string' || Buffer.byteLength(args.content) > MAX_NOTE_CONTENT_BYTES) {
      return { error: 'invalid_note_content' };
    }
    const rawId = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined;
    const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
    const expected = args.expected_revision === undefined ? undefined : Number(args.expected_revision);
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0)) {
      return { error: 'invalid_note_revision' };
    }

    const live = await this.fetchLiveTree();
    await this.deps.guard();
    const redacted = this.redactor().text(args.content);
    const nowIso = new Date().toISOString();

    if (rawId && (this.entries.has(rawId) || isPhysicalNoteId(rawId))) {
      if (expected === undefined || expected < 1) return { error: 'invalid_note_revision' };
      const resolved = this.resolveInOverlay(rawId, live);
      if (!resolved) return { error: 'note_not_found' };
      const targetPath = resolved.kind === 'staged' ? resolved.entry.path : resolved.file.path;
      const blocked = ephemeralNoteArtifact(targetPath);
      if (blocked) return { error: blocked.code, reason: blocked.reason, message: blocked.message };

      if (resolved.kind === 'staged') {
        const entry = resolved.entry;
        if (entry.baseBinary) return { error: 'unsupported_note_format' };
        if (expected !== entry.stagedRevision) return { error: 'note_revision_changed' };
        entry.content = redacted;
        entry.contentDirty = true;
        entry.deleted = false;
        entry.stagedRevision += 1;
        entry.updatedAt = nowIso;
        return { id: entry.key, path: entry.path, revision: entry.stagedRevision, staged: true };
      }
      const f = resolved.file;
      if (f.binary) return { error: 'unsupported_note_format' };
      this.assertNotDrifted(f);
      if (expected !== f.revision) return { error: 'note_revision_changed' };
      const entry: StagedProjectEntry = {
        key: f.id,
        isNew: false,
        base: { id: f.id, path: f.path, revision: f.revision, deleted: f.deleted },
        baseBytes: f.bytes,
        baseBinary: Boolean(f.binary),
        path: f.path,
        stagedRevision: f.revision + 1,
        content: redacted,
        contentDirty: true,
        moved: false,
        deleted: false,
        updatedAt: nowIso,
      };
      this.entries.set(entry.key, entry);
      return { id: entry.key, path: entry.path, revision: entry.stagedRevision, staged: true };
    }

    const rel = knowledgePath(stripNotesPrefix(String(rawPath ?? '')));
    const blocked = ephemeralNoteArtifact(rel);
    if (blocked) return { error: blocked.code, reason: blocked.reason, message: blocked.message };

    const resolved = this.resolveInOverlay(rel, live);
    if (resolved?.kind === 'staged') {
      const entry = resolved.entry;
      if (entry.baseBinary) return { error: 'unsupported_note_format' };
      if (expected !== undefined && expected !== entry.stagedRevision) return { error: 'note_revision_changed' };
      entry.content = redacted;
      entry.contentDirty = true;
      entry.deleted = false;
      entry.stagedRevision += 1;
      entry.updatedAt = nowIso;
      return { id: entry.key, path: entry.path, revision: entry.stagedRevision, staged: true };
    }
    if (resolved?.kind === 'live') {
      const f = resolved.file;
      if (f.binary) return { error: 'unsupported_note_format' };
      this.assertNotDrifted(f);
      if (expected !== undefined && expected !== f.revision) return { error: 'note_revision_changed' };
      const entry: StagedProjectEntry = {
        key: f.id,
        isNew: false,
        base: { id: f.id, path: f.path, revision: f.revision, deleted: f.deleted },
        baseBytes: f.bytes,
        baseBinary: Boolean(f.binary),
        path: f.path,
        stagedRevision: f.revision + 1,
        content: redacted,
        contentDirty: true,
        moved: false,
        deleted: false,
        updatedAt: nowIso,
      };
      this.entries.set(entry.key, entry);
      return { id: entry.key, path: entry.path, revision: entry.stagedRevision, staged: true };
    }

    if (expected !== undefined && expected !== 0) return { error: 'note_revision_changed' };
    const key = `staged:${++this.seq}`;
    const entry: StagedProjectEntry = {
      key,
      isNew: true,
      base: null,
      baseBytes: 0,
      baseBinary: false,
      path: rel,
      stagedRevision: 1,
      content: redacted,
      contentDirty: true,
      moved: false,
      deleted: false,
      updatedAt: nowIso,
    };
    this.entries.set(key, entry);
    return { id: entry.key, path: entry.path, revision: entry.stagedRevision, staged: true };
  }

  async move(args: Json): Promise<Json> {
    fields(args, ['id', 'path', 'expected_revision']);
    const expected = Number(args.expected_revision);
    if (!Number.isSafeInteger(expected) || expected < 1) return { error: 'invalid_note_revision' };
    const dest = knowledgePath(stripNotesPrefix(text(args.path, 500)));
    const blocked = ephemeralNoteArtifact(dest);
    if (blocked) return { error: blocked.code, reason: blocked.reason, message: blocked.message };

    const live = await this.fetchLiveTree();
    await this.deps.guard();
    const resolved = this.resolveInOverlay(text(args.id, 500), live);
    if (!resolved) return { error: 'note_not_found' };

    const sourceKey = resolved.kind === 'staged' ? resolved.entry.key : resolved.file.id;
    const sourcePath = resolved.kind === 'staged' ? resolved.entry.path : resolved.file.path;
    const currentRev = resolved.kind === 'staged' ? resolved.entry.stagedRevision : resolved.file.revision;
    if (resolved.kind === 'live') this.assertNotDrifted(resolved.file);
    if (expected !== currentRev) return { error: 'note_revision_changed' };
    if (sourcePath === dest) {
      return { id: sourceKey, path: dest, revision: currentRev, staged: true };
    }

    // Destination must not collide with any other staged entry or any live catalog path not moved away.
    for (const other of this.entries.values()) {
      if (other.key === sourceKey) continue;
      if (other.isNew && other.deleted) continue;
      if (other.path === dest) return { error: 'note_path_conflict' };
    }
    const liveDest = live.files.find(f => f.path === dest && !this.entries.has(f.id));
    if (liveDest) return { error: 'note_path_conflict' };

    const nowIso = new Date().toISOString();
    if (resolved.kind === 'staged') {
      const entry = resolved.entry;
      entry.path = dest;
      entry.moved = !entry.isNew && dest !== entry.base!.path;
      entry.stagedRevision += 1;
      entry.updatedAt = nowIso;
      return { id: entry.key, path: entry.path, revision: entry.stagedRevision, staged: true };
    }

    const f = resolved.file;
    const entry: StagedProjectEntry = {
      key: f.id,
      isNew: false,
      base: { id: f.id, path: f.path, revision: f.revision, deleted: f.deleted },
      baseBytes: f.bytes,
      baseBinary: Boolean(f.binary),
      path: dest,
      stagedRevision: f.revision + 1,
      contentDirty: false,
      moved: true,
      deleted: f.deleted,
      updatedAt: nowIso,
    };
    this.entries.set(entry.key, entry);
    return { id: entry.key, path: entry.path, revision: entry.stagedRevision, staged: true };
  }

  async delete(args: Json): Promise<Json> {
    fields(args, ['id', 'path', 'expected_revision']);
    const target = typeof args.id === 'string' && args.id.trim()
      ? args.id.trim()
      : typeof args.path === 'string' && args.path.trim()
        ? args.path.trim()
        : '';
    if (!target) return { error: 'invalid_note_path' };
    const expected = args.expected_revision === undefined ? undefined : Number(args.expected_revision);
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 1)) {
      return { error: 'invalid_note_revision' };
    }

    const live = await this.fetchLiveTree();
    await this.deps.guard();
    const resolved = this.resolveInOverlay(text(target, 500), live);
    if (!resolved) return { error: 'note_not_found' };

    const nowIso = new Date().toISOString();
    if (resolved.kind === 'staged') {
      const entry = resolved.entry;
      if (entry.deleted) return { error: 'note_not_found' };
      if (expected !== undefined && expected !== entry.stagedRevision) return { error: 'note_revision_changed' };
      const displayPath = entry.path;
      entry.deleted = true;
      entry.contentDirty = false;
      entry.content = undefined;
      if (!entry.isNew && entry.base) {
        const basePathTaken = [...this.entries.values()].some(
          other => other.key !== entry.key && !(other.isNew && other.deleted) && other.path === entry.base!.path,
        );
        if (!basePathTaken) {
          entry.moved = false;
          entry.path = entry.base.path;
        }
      }
      entry.stagedRevision += 1;
      entry.updatedAt = nowIso;
      return { id: entry.key, path: displayPath, revision: entry.stagedRevision, deleted: true, staged: true };
    }

    const f = resolved.file;
    if (f.deleted) return { error: 'note_not_found' };
    this.assertNotDrifted(f);
    if (expected !== undefined && expected !== f.revision) return { error: 'note_revision_changed' };
    const entry: StagedProjectEntry = {
      key: f.id,
      isNew: false,
      base: { id: f.id, path: f.path, revision: f.revision, deleted: f.deleted },
      baseBytes: f.bytes,
      baseBinary: Boolean(f.binary),
      path: f.path,
      stagedRevision: f.revision + 1,
      contentDirty: false,
      moved: false,
      deleted: true,
      updatedAt: nowIso,
    };
    this.entries.set(entry.key, entry);
    return { id: entry.key, path: f.path, revision: entry.stagedRevision, deleted: true, staged: true };
  }

  /**
   * Atomically verifies live revisions and commits all staged project-note mutations.
   * On pre-flight revision conflict, zero writes are executed.
   * On mid-commit race or transient manager failure, already-applied mutations are rolled back in reverse order.
   */
  async commit(): Promise<void> {
    if (this.committed) return;
    const pending = this.effectivePending();
    if (!pending.length) {
      this.committed = true;
      return;
    }

    await this.deps.guard();
    const live = await this.fetchLiveTree();
    await this.deps.guard();

    const liveById = new Map(live.files.map(f => [f.id, f]));
    const liveByPath = new Map(live.files.map(f => [f.path, f]));
    const movingAwayPaths = new Set(pending.filter(e => !e.isNew && e.moved && e.base).map(e => e.base!.path));

    const conflicts: string[] = [];
    for (const entry of pending) {
      if (entry.isNew) {
        const occupied = liveByPath.get(entry.path);
        if (occupied && !movingAwayPaths.has(entry.path)) {
          conflicts.push(entry.path);
        }
        continue;
      }
      const base = entry.base!;
      const cur = liveById.get(base.id);
      if (!cur || cur.revision !== base.revision || cur.path !== base.path || cur.deleted !== base.deleted) {
        conflicts.push(base.path);
        continue;
      }
      if (entry.moved) {
        const destOccupied = liveByPath.get(entry.path);
        if (destOccupied && destOccupied.id !== base.id && !movingAwayPaths.has(entry.path)) {
          conflicts.push(entry.path);
        }
      }
    }
    if (conflicts.length) {
      const unique = [...new Set(conflicts)].sort();
      fail(409, 'note_revision_changed', undefined, {
        conflicts: unique,
        message: `Concurrent changes detected on project note(s): ${unique.join(', ')}. Staged consolidation changes were discarded without overwriting newer edits.`,
      });
    }

    // Order moves topologically so chains like a->b, b->c execute b->c before a->b.
    const moves = pending.filter(e => !e.isNew && e.moved);
    const orderedMoves = topologicalOrderMoves(moves);
    const deletes = pending.filter(e => !e.isNew && e.deleted);
    const updates = pending.filter(e => !e.isNew && !e.deleted && e.contentDirty);
    const creates = pending.filter(e => e.isNew && !e.deleted);

    const existingDirs = new Set(live.directories);
    const dirsToCreate: string[] = [];
    for (const entry of orderedMoves) {
      for (const anc of ancestorDirs(entry.path)) {
        if (!existingDirs.has(anc) && !dirsToCreate.includes(anc)) {
          dirsToCreate.push(anc);
        }
      }
    }

    const applied: AppliedProjectRollback[] = [];
    const createdDirs: string[] = [];
    const currentRevByKey = new Map<string, number>();
    const committedChanges: ConsolidationFileChange[] = [];
    const committedDeletes: ConsolidationFileChange[] = [];
    const repoId = this.deps.repositoryId;

    try {
      for (const dir of dirsToCreate) {
        await this.deps.guard();
        await this.deps.manager.call('POST', `/v1/projects/${repoId}/file-tree/directories`, { path: dir });
        createdDirs.push(dir);
      }

      for (const entry of orderedMoves) {
        await this.deps.guard();
        const base = entry.base!;
        const moved = await this.deps.manager.call('POST', `/v1/projects/${repoId}/file-tree/${encodeURIComponent(base.id)}/move`, {
          path: entry.path,
          expected_revision: base.revision,
          actor: this.actorTag,
        });
        const file = moved?.file ?? moved;
        const afterRev = Number(file?.revision ?? base.revision + 1);
        currentRevByKey.set(entry.key, afterRev);
        applied.push({ kind: 'move', id: base.id, fromPath: base.path, toPath: entry.path, beforeRevision: base.revision, afterRevision: afterRev });
        if (!entry.contentDirty && !entry.deleted) {
          committedChanges.push({ path: String(file?.path ?? entry.path), id: String(file?.id ?? base.id), revision: afterRev, action: 'moved' });
        }
      }

      for (const entry of deletes) {
        await this.deps.guard();
        const base = entry.base!;
        const expectedRev = currentRevByKey.get(entry.key) ?? base.revision;
        const deleted = await this.deps.manager.call('DELETE', `/v1/projects/${repoId}/file-tree/${encodeURIComponent(base.id)}`, {
          expected_revision: expectedRev,
          actor: this.actorTag,
        });
        const file = deleted?.file ?? deleted;
        const afterRev = Number(file?.revision ?? expectedRev + 1);
        applied.push({ kind: 'delete', id: base.id, path: entry.path, beforeRevision: expectedRev, afterRevision: afterRev });
        committedDeletes.push({ path: String(file?.path ?? entry.path), id: String(file?.id ?? base.id), revision: afterRev, action: 'deleted' });
      }

      for (const entry of updates) {
        await this.deps.guard();
        const base = entry.base!;
        const expectedRev = currentRevByKey.get(entry.key) ?? base.revision;
        const saved = await this.deps.manager.call('PUT', `/v1/projects/${repoId}/file-tree/${encodeURIComponent(base.id)}`, {
          content: entry.content ?? '',
          expected_revision: expectedRev,
          actor: this.actorTag,
        });
        const file = saved?.file ?? saved;
        const afterRev = Number(file?.revision ?? expectedRev + 1);
        applied.push({
          kind: 'update',
          id: base.id,
          path: entry.path,
          beforeRevision: expectedRev,
          beforeDeleted: !entry.moved && base.deleted,
          afterRevision: afterRev,
        });
        committedChanges.push({
          path: String(file?.path ?? entry.path),
          id: String(file?.id ?? base.id),
          revision: afterRev,
          action: entry.moved ? 'moved' : 'updated',
        });
      }

      for (const entry of creates) {
        await this.deps.guard();
        const created = await this.deps.manager.call('POST', `/v1/projects/${repoId}/file-tree`, {
          path: entry.path,
          content: entry.content ?? '',
          actor: this.actorTag,
          create_parents: true,
        });
        const file = created?.file ?? created;
        const afterRev = Number(file?.revision ?? 1);
        const createdId = String(file?.id ?? '');
        if (createdId) {
          applied.push({ kind: 'create', id: createdId, path: String(file?.path ?? entry.path), afterRevision: afterRev });
        }
        committedChanges.push({
          path: String(file?.path ?? entry.path),
          id: createdId || undefined,
          revision: afterRev,
          action: 'created',
        });
      }
    } catch (error) {
      await this.rollbackApplied(applied, createdDirs);
      throw error;
    }

    for (const change of committedChanges) this.deps.mutations.recordChanged(change);
    for (const del of committedDeletes) this.deps.mutations.recordDeleted(del);
    this.committed = true;
  }

  private async rollbackApplied(applied: AppliedProjectRollback[], createdDirs: string[]): Promise<void> {
    const repoId = this.deps.repositoryId;
    for (const rec of [...applied].reverse()) {
      try {
        if (rec.kind === 'create') {
          await this.deps.manager.call('DELETE', `/v1/projects/${repoId}/file-tree/${encodeURIComponent(rec.id)}`, {
            expected_revision: rec.afterRevision,
            actor: this.rollbackActorTag,
          });
        } else if (rec.kind === 'update') {
          if (rec.beforeDeleted) {
            await this.deps.manager.call('DELETE', `/v1/projects/${repoId}/file-tree/${encodeURIComponent(rec.id)}`, {
              expected_revision: rec.afterRevision,
              actor: this.rollbackActorTag,
            });
          } else {
            await this.deps.manager.call('POST', `/v1/projects/${repoId}/file-tree/${encodeURIComponent(rec.id)}/restore`, {
              revision: rec.beforeRevision,
              expected_revision: rec.afterRevision,
              actor: this.rollbackActorTag,
            });
          }
        } else if (rec.kind === 'delete') {
          await this.deps.manager.call('POST', `/v1/projects/${repoId}/file-tree/${encodeURIComponent(rec.id)}/restore`, {
            revision: rec.beforeRevision,
            expected_revision: rec.afterRevision,
            actor: this.rollbackActorTag,
          });
        } else if (rec.kind === 'move') {
          await this.deps.manager.call('POST', `/v1/projects/${repoId}/file-tree/${encodeURIComponent(rec.id)}/move`, {
            path: rec.fromPath,
            expected_revision: rec.afterRevision,
            actor: this.rollbackActorTag,
          });
        }
      } catch (rollbackError) {
        console.error(`[memory-consolidation] rollback failed for ${rec.kind} ${rec.id}:`, rollbackError instanceof Error ? rollbackError.message : rollbackError);
      }
    }
    for (const dir of [...createdDirs].reverse()) {
      await this.deps.manager.call('DELETE', `/v1/projects/${repoId}/file-tree/directories`, { path: dir }).catch(() => {});
    }
  }
}

function topologicalOrderMoves(moves: StagedProjectEntry[]): StagedProjectEntry[] {
  if (moves.length <= 1) return moves;
  const byFrom = new Map<string, StagedProjectEntry>();
  for (const m of moves) byFrom.set(m.base!.path, m);
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const result: StagedProjectEntry[] = [];

  const visit = (entry: StagedProjectEntry) => {
    const key = entry.key;
    if (visited.has(key)) return;
    if (visiting.has(key)) fail(409, 'note_path_conflict');
    visiting.add(key);
    const blocker = byFrom.get(entry.path);
    if (blocker && blocker.key !== key) visit(blocker);
    visiting.delete(key);
    visited.add(key);
    result.push(entry);
  };
  for (const m of moves) visit(m);
  return result;
}

type AssistantLiveRead =
  | { kind: 'missing' }
  | { kind: 'directory' }
  | { kind: 'file'; data: Buffer; size: number; sha256: string };

interface StagedAssistantEntry {
  kind: 'write' | 'delete';
  content?: string;
  bytes?: number;
  existedAtBase: boolean;
  updatedAt: string;
}

/**
 * In-memory staging overlay for assistant private memory consolidation (`~/memory/`).
 * - Buffers every `write_file` and `delete_file` strictly inside `~/memory/` until `commit()` on `finish_consolidation`.
 * - Provides read-your-own-writes visibility to `list_files` and `read_file`.
 * - Snapshots SHA-256 baselines to prevent silently overwriting concurrent edits and rolls back on mid-commit failure.
 */
export class AssistantMemoryStaging implements ConsolidationStagingHandle {
  private committed = false;
  private readonly baselines = new Map<string, { sha256: string | null; raw: string | null }>();
  private readonly staged = new Map<string, StagedAssistantEntry>();
  private readonly deletedDirs = new Map<string, Set<string>>();

  constructor(
    private readonly deps: {
      store: Store;
      home: AssistantHomeAccessor;
      guard: () => Promise<void>;
      mutations: ConsolidationMutationTracker;
    },
  ) {}

  private useContainer(): boolean {
    return Boolean(this.deps.home.computer?.isHeld());
  }

  private async liveRead(rel: string): Promise<AssistantLiveRead> {
    try {
      const file = this.useContainer()
        ? await this.deps.home.computer!.readHomeFile(rel, ASSISTANT_READ_LIMIT)
        : await this.deps.home.homes.read(this.deps.home.directory, rel, ASSISTANT_READ_LIMIT);
      return { kind: 'file', data: file.data, size: file.size, sha256: sha256Hex(file.data) };
    } catch (error) {
      const code = (error as any)?.code;
      if (code === 'file_not_found' || code === 'ENOENT') return { kind: 'missing' };
      if (code === 'regular_file_required' || code === 'EISDIR') return { kind: 'directory' };
      throw error;
    }
  }

  private async liveList(rel: string | null, recursive: boolean): Promise<{ exists: boolean; entries: Json[]; truncated: boolean }> {
    return this.useContainer()
      ? await this.deps.home.computer!.listHomeFiles(rel, recursive)
      : await this.deps.home.homes.list(this.deps.home.directory, rel, recursive);
  }

  private async liveWrite(rel: string, content: string): Promise<{ path: string; bytes: number }> {
    return this.useContainer()
      ? await this.deps.home.computer!.writeHomeMemoryText(rel, content)
      : await this.deps.home.homes.writeMemoryText(this.deps.home.directory, rel, content);
  }

  private async liveDelete(rel: string): Promise<Json> {
    return this.useContainer()
      ? await this.deps.home.computer!.deleteHomeFile(rel)
      : await this.deps.home.homes.remove(this.deps.home.directory, rel);
  }

  private async ensureBaseline(rel: string): Promise<{ sha256: string | null; raw: string | null }> {
    const existing = this.baselines.get(rel);
    const live = await this.liveRead(rel);
    if (live.kind === 'directory') fail(400, 'regular_file_required');
    const liveSha = live.kind === 'file' ? live.sha256 : null;
    if (existing) {
      if (!this.staged.has(rel) && existing.sha256 !== liveSha) {
        fail(409, 'memory_revision_changed', undefined, { path: '~/' + rel });
      }
      return existing;
    }
    const snap = { sha256: liveSha, raw: live.kind === 'file' ? live.data.toString('utf8') : null };
    this.baselines.set(rel, snap);
    return snap;
  }

  private effectivePending(): { rel: string; entry: StagedAssistantEntry }[] {
    if (this.committed) return [];
    const out: { rel: string; entry: StagedAssistantEntry }[] = [];
    for (const [rel, entry] of this.staged.entries()) {
      if (entry.kind === 'delete' && !entry.existedAtBase) continue;
      if (entry.kind === 'write') {
        const base = this.baselines.get(rel);
        if (base && base.sha256 !== null && sha256Hex(Buffer.from(entry.content ?? '', 'utf8')) === base.sha256) continue;
      }
      out.push({ rel, entry });
    }
    return out;
  }

  hasPending(): boolean {
    return this.effectivePending().length > 0 || (!this.committed && this.deletedDirs.size > 0);
  }

  pendingCount(): number {
    return this.effectivePending().length + (!this.committed ? this.deletedDirs.size : 0);
  }

  async executeTool(name: string, args: Json): Promise<Json | undefined> {
    if (name === 'list_files') return this.list(args);
    if (name === 'read_file') return this.read(args);
    if (name === 'write_file') return this.write(args);
    if (name === 'delete_file') return this.delete(args);
    return undefined;
  }

  private async list(args: Json): Promise<Json> {
    fields(args, ['path', 'recursive']);
    const rel = readHomeRelative(args.path, '~/memory');
    if (rel && SENSITIVE_HOME_READ.test(rel)) return { error: 'memory_sensitive_path' };
    const recursive = args.recursive !== false;
    const listed = await this.liveList(rel, recursive);
    await this.deps.guard();

    const prefix = rel ? rel + '/' : '';
    const entryMap = new Map<string, Json>();
    for (const entry of listed.entries || []) {
      const subPath = String(entry.path || '');
      const fullPath = prefix + subPath;
      if (SENSITIVE_HOME_READ.test(fullPath)) continue;
      // Skip live entries covered by a staged delete or deleted dir.
      const stagedDirect = this.staged.get(fullPath);
      if (stagedDirect?.kind === 'delete') continue;
      let removedByDir = false;
      for (const dir of this.deletedDirs.keys()) {
        if (fullPath === dir || fullPath.startsWith(dir + '/')) {
          removedByDir = true;
          break;
        }
      }
      if (removedByDir) continue;
      entryMap.set(subPath, entry);
    }

    let exists = listed.exists;
    for (const [stagedRel, entry] of this.staged.entries()) {
      if (entry.kind !== 'write') continue;
      if (!stagedRel.startsWith(prefix)) continue;
      const sub = stagedRel.slice(prefix.length);
      if (!sub) continue;
      exists = true;
      if (!recursive) {
        const slash = sub.indexOf('/');
        if (slash >= 0) {
          const dirName = sub.slice(0, slash);
          if (!entryMap.has(dirName)) entryMap.set(dirName, { path: dirName, type: 'directory' });
        } else {
          entryMap.set(sub, { path: sub, type: 'file', size: entry.bytes ?? 0, modified_at: entry.updatedAt });
        }
      } else {
        for (const anc of ancestorDirs(sub)) {
          if (!entryMap.has(anc)) entryMap.set(anc, { path: anc, type: 'directory' });
        }
        entryMap.set(sub, { path: sub, type: 'file', size: entry.bytes ?? 0, modified_at: entry.updatedAt });
      }
    }

    const safeEntries = [...entryMap.values()]
      .filter(e => !SENSITIVE_HOME_READ.test(String(e.path || '')))
      .sort((a, b) => String(a.path).localeCompare(String(b.path)));
    return { path: '~/' + (rel ?? ''), exists, entries: safeEntries, truncated: listed.truncated };
  }

  private async read(args: Json): Promise<Json> {
    fields(args, ['path', 'offset', 'limit']);
    const rel = readHomeRelative(args.path, '');
    if (!rel) return { error: 'regular_file_required' };
    if (SENSITIVE_HOME_READ.test(rel)) return { error: 'memory_sensitive_path' };
    const offset = args.offset === undefined ? 0 : Number(args.offset);
    const limit = args.limit === undefined ? DEFAULT_RECORD_CHARS : Number(args.limit);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECORD_CHARS) {
      return { error: 'invalid_pagination' };
    }

    if (isMemorySubpath(rel)) {
      const staged = this.staged.get(rel);
      if (staged?.kind === 'delete') return { error: 'file_not_found' };
      if (staged?.kind === 'write') {
        const full = staged.content ?? '';
        return {
          path: '~/' + rel,
          content: full.slice(offset, offset + limit),
          offset,
          next_offset: offset + limit < full.length ? offset + limit : null,
          total_characters: full.length,
          size: staged.bytes ?? Buffer.byteLength(full, 'utf8'),
          staged: true,
        };
      }
      for (const dir of this.deletedDirs.keys()) {
        if (rel === dir || rel.startsWith(dir + '/')) return { error: 'file_not_found' };
      }
    }

    const file = this.useContainer()
      ? await this.deps.home.computer!.readHomeFile(rel, ASSISTANT_READ_LIMIT)
      : await this.deps.home.homes.read(this.deps.home.directory, rel, ASSISTANT_READ_LIMIT);
    await this.deps.guard();
    if (isMemorySubpath(rel) && !this.staged.has(rel)) {
      this.baselines.set(rel, { sha256: sha256Hex(file.data), raw: file.data.toString('utf8') });
    }
    const full = configuredRedactor(this.deps.store).text(file.data.toString('utf8'));
    return {
      path: '~/' + rel,
      content: full.slice(offset, offset + limit),
      offset,
      next_offset: offset + limit < full.length ? offset + limit : null,
      total_characters: full.length,
      size: file.size,
      ...(file.size > ASSISTANT_READ_LIMIT ? { truncated: true } : {}),
    };
  }

  private async write(args: Json): Promise<Json> {
    fields(args, ['path', 'content']);
    if (this.deps.home.mode === 'ro') return { error: 'assistant_home_read_only' };
    if (typeof args.content !== 'string' || args.content.includes('\0') || Buffer.byteLength(args.content) > MAX_NOTE_CONTENT_BYTES) {
      return { error: 'invalid_memory_content' };
    }
    const normalized = normalizeAssistantMemoryPath(args.path);
    await this.deps.guard();
    const base = await this.ensureBaseline(normalized);
    await this.deps.guard();
    const redacted = configuredRedactor(this.deps.store).text(args.content);
    const bytes = Buffer.byteLength(redacted, 'utf8');
    // If a parent dir was staged for deletion, clear that dir deletion so the revived path stays intact.
    for (const dir of [...this.deletedDirs.keys()]) {
      if (normalized === dir || normalized.startsWith(dir + '/')) this.deletedDirs.delete(dir);
    }
    this.staged.set(normalized, {
      kind: 'write',
      content: redacted,
      bytes,
      existedAtBase: base.sha256 !== null,
      updatedAt: new Date().toISOString(),
    });
    return { path: '~/' + normalized, written: true, bytes, staged: true };
  }

  private async delete(args: Json): Promise<Json> {
    fields(args, ['path']);
    const normalized = normalizeAssistantMemoryPath(args.path);
    await this.deps.guard();
    const nowIso = new Date().toISOString();

    let foundAnything = false;
    // Handle any staged files under normalized/ (if deleting a directory) or exact match.
    for (const [rel, entry] of [...this.staged.entries()]) {
      if (rel === normalized || rel.startsWith(normalized + '/')) {
        if (entry.kind === 'write') foundAnything = true;
        if (entry.existedAtBase) {
          this.staged.set(rel, { kind: 'delete', existedAtBase: true, updatedAt: nowIso });
        } else {
          this.staged.delete(rel);
        }
      }
    }

    const live = await this.liveRead(normalized);
    await this.deps.guard();
    if (live.kind === 'file') {
      foundAnything = true;
      if (!this.baselines.has(normalized)) {
        this.baselines.set(normalized, { sha256: live.sha256, raw: live.data.toString('utf8') });
      }
      this.staged.set(normalized, { kind: 'delete', existedAtBase: true, updatedAt: nowIso });
      return { path: '~/' + normalized, deleted: true, directory: false, staged: true };
    }
    if (live.kind === 'directory') {
      foundAnything = true;
      const children = await this.liveList(normalized, true);
      await this.deps.guard();
      const observedChildren = new Set<string>();
      for (const child of children.entries || []) {
        if (child.type !== 'file') continue;
        const childRel = `${normalized}/${String(child.path)}`;
        observedChildren.add(childRel);
        if (!this.baselines.has(childRel)) {
          const childLive = await this.liveRead(childRel);
          if (childLive.kind === 'file') {
            this.baselines.set(childRel, { sha256: childLive.sha256, raw: childLive.data.toString('utf8') });
          }
        }
        this.staged.set(childRel, { kind: 'delete', existedAtBase: true, updatedAt: nowIso });
      }
      this.deletedDirs.set(normalized, observedChildren);
      return { path: '~/' + normalized, deleted: true, directory: true, staged: true };
    }
    return { path: '~/' + normalized, deleted: foundAnything, staged: true };
  }

  /**
   * Atomically verifies SHA-256 baselines and commits staged ~/memory/ mutations.
   * On concurrent drift, zero disk writes occur. On mid-commit error, applied writes/deletes are rolled back.
   */
  async commit(): Promise<void> {
    if (this.committed) return;
    const pending = this.effectivePending();
    const dirsToDelete = [...this.deletedDirs.keys()].sort((a, b) => b.length - a.length);
    if (!pending.length && !dirsToDelete.length) {
      this.committed = true;
      return;
    }

    await this.deps.guard();

    // Pre-flight conflict check against live disk contents.
    const conflicts: string[] = [];
    for (const { rel } of pending) {
      const base = this.baselines.get(rel);
      const live = await this.liveRead(rel);
      const liveSha = live.kind === 'file' ? live.sha256 : null;
      if (live.kind === 'directory' || (base && base.sha256 !== liveSha)) {
        conflicts.push('~/' + rel);
      }
    }
    for (const dir of dirsToDelete) {
      const observedChildren = this.deletedDirs.get(dir) ?? new Set<string>();
      const liveDir = await this.liveList(dir, true);
      if (liveDir.exists) {
        for (const child of liveDir.entries || []) {
          if (child.type !== 'file') continue;
          const childRel = `${dir}/${String(child.path)}`;
          if (!observedChildren.has(childRel)) conflicts.push('~/' + childRel);
        }
      }
    }
    if (conflicts.length) {
      const unique = [...new Set(conflicts)].sort();
      fail(409, 'memory_revision_changed', undefined, {
        conflicts: unique,
        message: `Concurrent changes detected on assistant memory file(s): ${unique.join(', ')}. Staged consolidation changes were discarded without overwriting newer edits.`,
      });
    }

    const applied: { rel: string; previousContent: string | null }[] = [];
    const committedChanges: ConsolidationFileChange[] = [];
    const committedDeletes: ConsolidationFileChange[] = [];

    try {
      for (const { rel, entry } of pending) {
        await this.deps.guard();
        const prev = this.baselines.get(rel)?.raw ?? null;
        if (entry.kind === 'write') {
          await this.liveWrite(rel, entry.content ?? '');
          applied.push({ rel, previousContent: prev });
          committedChanges.push({
            path: rel.slice('memory/'.length),
            action: entry.existedAtBase ? 'updated' : 'created',
          });
        } else {
          const removed = await this.liveDelete(rel);
          applied.push({ rel, previousContent: prev });
          if (removed?.deleted) {
            committedDeletes.push({ path: rel.slice('memory/'.length), action: 'deleted' });
          }
        }
      }
      for (const dir of dirsToDelete) {
        await this.deps.guard();
        // Only remove if no staged write resides inside this directory.
        const hasChildWrite = pending.some(p => p.entry.kind === 'write' && p.rel.startsWith(dir + '/'));
        if (!hasChildWrite) {
          await this.liveDelete(dir);
        }
      }
      await this.deps.home.homes.touch(this.deps.home.ownerId);
    } catch (error) {
      for (const rec of [...applied].reverse()) {
        try {
          if (rec.previousContent === null) await this.liveDelete(rec.rel);
          else await this.liveWrite(rec.rel, rec.previousContent);
        } catch (rollbackError) {
          console.error(`[memory-consolidation] assistant memory rollback failed for ${rec.rel}:`, rollbackError instanceof Error ? rollbackError.message : rollbackError);
        }
      }
      throw error;
    }

    for (const change of committedChanges) this.deps.mutations.recordChanged(change);
    for (const del of committedDeletes) this.deps.mutations.recordDeleted(del);
    this.committed = true;
  }
}
