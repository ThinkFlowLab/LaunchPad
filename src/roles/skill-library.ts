import { lockProjectConfiguration, readPolicy } from '../projects/repo/configuration.js';
import { oldRow } from '../tasks/repo/shape.js';
import { readRepository } from '../tasks/repo/reads.js';
import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { parse } from 'yaml';
import type { Store, Row } from '../storage/database.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, HttpError, type Json } from '../core/security.js';
import { Redactor, TaskError } from '../agent/common.js';
import { GitHub, repositoryTree } from '../github/client.js';
import type { Mirror } from '../agent/git-cache.js';
import { safeSkillSubpath, skillEntryPath, skillTreePath, trustedCachedRuleFiles } from '../rules/service.js';
import { listBuiltinSkillSlugs, MAX_SKILL_BUNDLES, readBuiltinSkillDirectory, SKILL_MAX_FILES } from './builtin-skills.js';
import type { SkillStoreFile } from './skill-store.js';

export type SkillOrigin = 'builtin' | 'repository' | 'console' | 'personal';
export type SkillScopeKind = 'builtin' | 'project' | 'personal';
export type SkillFileEncoding = 'utf8' | 'base64';

export const SKILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const SKILL_ID_PATTERN = /^(?:builtin:[a-z0-9][a-z0-9._-]{0,63}|(?:repository|console|personal):[A-Za-z0-9._-]{1,64}:[a-z0-9][a-z0-9._-]{0,63})$/;
export { SKILL_MAX_FILES, MAX_SKILL_BUNDLES };
export const SKILL_MAX_FILE_BYTES = 512 * 1024;
export const SKILL_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
export const SKILL_MAX_NAME_LENGTH = 120;
export const SKILL_MAX_DESCRIPTION_LENGTH = 1000;
export const LIBRARY_BUNDLE_MAX_ITEMS = 64;
export const LIBRARY_BUNDLE_MAX_FILES = 512;
export const LIBRARY_BUNDLE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Controlled non-executable binary asset extensions permitted inside a versioned skill directory.
 * Arbitrary binaries (executables, shared libraries, archives, wasm) are rejected fail-closed.
 */
export const CONTROLLED_ASSET_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp',
  '.pdf', '.woff', '.woff2', '.ttf', '.otf',
]);

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;
const DESCRIPTION_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export interface SkillFileInput {
  path: string;
  content: string;
  encoding?: SkillFileEncoding;
  executable?: boolean;
}

export interface SkillVersionFileSummary {
  path: string;
  sha256: string;
  bytes: number;
  encoding: SkillFileEncoding;
  executable?: boolean;
}

export interface SkillVersionFile extends SkillVersionFileSummary {
  content: string;
}

export interface SkillSummary {
  id: string;
  scope_kind: SkillScopeKind;
  repository_id: string | null;
  owner_principal_id?: string | null;
  slug: string;
  origin: SkillOrigin;
  name: string;
  description: string;
  latest_version: number;
  latest_content_hash: string;
  file_count: number;
  total_bytes: number;
  source_path: string | null;
  source_meta: Record<string, unknown>;
  can_edit: boolean;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
}

export interface SkillVersionSummary {
  skill_id: string;
  version: number;
  name: string;
  description: string;
  content_hash: string;
  file_count: number;
  total_bytes: number;
  source_meta: Record<string, unknown>;
  files: SkillVersionFileSummary[];
  created_at: string;
  created_by: string | null;
}

export interface SkillVersionDetail extends Omit<SkillVersionSummary, 'files'> {
  files: SkillVersionFile[];
}

export interface DiscoveredRepositorySkill {
  path: string;
  slug: string;
  name: string;
  description: string;
  file_count: number;
  total_bytes: number;
  imported_skill_id: string | null;
  imported_version: number | null;
}

const sha256Buffer = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
const sha256Text = (value: string) => createHash('sha256').update(value).digest('hex');
const nowIso = () => new Date().toISOString();

export function builtinSkillId(slug: string): string {
  if (!SKILL_SLUG_PATTERN.test(slug)) fail(400, 'invalid_skill_slug', 'slug');
  return `builtin:${slug}`;
}

export function projectSkillId(origin: 'repository' | 'console', repositoryId: string, slug: string): string {
  if (!SKILL_SLUG_PATTERN.test(slug)) fail(400, 'invalid_skill_slug', 'slug');
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(repositoryId)) fail(400, 'invalid_repository_id', 'repository_id');
  return `${origin}:${repositoryId}:${slug}`;
}

export function personalSkillId(principalId: string, slug: string): string {
  if (!SKILL_SLUG_PATTERN.test(slug)) fail(400, 'invalid_skill_slug', 'slug');
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(principalId)) fail(400, 'invalid_principal_id', 'principal_id');
  return `personal:${principalId}:${slug}`;
}

export function parseSkillId(id: string): { scope_kind: SkillScopeKind; origin: SkillOrigin; repository_id: string | null; owner_principal_id?: string | null; slug: string } | null {
  if (typeof id !== 'string' || !SKILL_ID_PATTERN.test(id)) return null;
  if (id.startsWith('builtin:')) {
    return { scope_kind: 'builtin', origin: 'builtin', repository_id: null, owner_principal_id: null, slug: id.slice('builtin:'.length) };
  }
  const first = id.indexOf(':');
  const second = id.indexOf(':', first + 1);
  if (first < 0 || second < 0) return null;
  const origin = id.slice(0, first) as 'repository' | 'console' | 'personal';
  const scopeId = id.slice(first + 1, second);
  const slug = id.slice(second + 1);
  if (origin === 'personal') {
    return { scope_kind: 'personal', origin: 'personal', repository_id: null, owner_principal_id: scopeId, slug };
  }
  return { scope_kind: 'project', origin, repository_id: scopeId, owner_principal_id: null, slug };
}

export function deriveSkillSlug(rawPath: string): string {
  const trimmed = rawPath.replace(/^\.agents\/skills\//, '').replace(/\/+$/, '').toLowerCase();
  const cleaned = trimmed
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 64);
  if (cleaned && SKILL_SLUG_PATTERN.test(cleaned)) return cleaned;
  return `skill-${sha256Text(rawPath).slice(0, 8)}`;
}

export function assertSafeSkillFilePath(raw: unknown, field = 'files'): string {
  if (typeof raw !== 'string') fail(400, 'invalid_skill_file', field);
  const value = raw as string;
  if (!value || value.length > 220 || value.startsWith('/') || value.endsWith('/') || value.includes('\\') || CONTROL_CHAR_PATTERN.test(value)) {
    fail(400, 'invalid_skill_file', field);
  }
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) {
    fail(400, 'invalid_skill_file', field);
  }
  return value;
}

/**
 * Strictly parses required `name` and `description` from leading YAML frontmatter of `SKILL.md`.
 */
export function parseStrictSkillFrontmatter(markdown: string, field = 'SKILL.md'): { name: string; description: string } {
  if (typeof markdown !== 'string' || markdown.includes('\0')) {
    throw Object.assign(new HttpError(400, 'invalid_skill_frontmatter', field), { detail: `${field} 必须是有效的 UTF-8 Markdown 文件。` });
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) {
    throw Object.assign(new HttpError(400, 'invalid_skill_frontmatter', field), {
      detail: `${field} 必须以 YAML frontmatter（---）开头并声明 name 与 description。`,
    });
  }
  let parsed: unknown;
  try {
    parsed = parse(match[1] ?? '', { maxAliasCount: 0 });
  } catch {
    throw Object.assign(new HttpError(400, 'invalid_skill_frontmatter', field), {
      detail: `${field} 的 YAML frontmatter 语法无效。`,
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new HttpError(400, 'invalid_skill_frontmatter', field), {
      detail: `${field} 的 YAML frontmatter 必须是键值映射。`,
    });
  }
  const record = parsed as Record<string, unknown>;
  const rawName = typeof record.name === 'string' ? record.name.trim() : '';
  if (!rawName || rawName.length > SKILL_MAX_NAME_LENGTH || CONTROL_CHAR_PATTERN.test(rawName)) {
    throw Object.assign(new HttpError(400, 'invalid_skill_frontmatter', `${field}.name`), {
      detail: `${field} 的 frontmatter 缺少合法的 name（1–${SKILL_MAX_NAME_LENGTH} 字符，单行无控制字符）。`,
    });
  }
  const rawDescription = typeof record.description === 'string' ? record.description.trim() : '';
  if (!rawDescription || rawDescription.length > SKILL_MAX_DESCRIPTION_LENGTH || DESCRIPTION_CONTROL_PATTERN.test(rawDescription)) {
    throw Object.assign(new HttpError(400, 'invalid_skill_frontmatter', `${field}.description`), {
      detail: `${field} 的 frontmatter 缺少合法的 description（1–${SKILL_MAX_DESCRIPTION_LENGTH} 字符）。`,
    });
  }
  return { name: rawName, description: rawDescription };
}

export function isControlledAssetPath(path: string): boolean {
  const ext = extname(path).toLowerCase();
  return CONTROLLED_ASSET_EXTENSIONS.has(ext);
}

/**
 * Classifies a raw blob from disk or Git into UTF-8 text or a controlled binary asset.
 * Non-UTF-8 / NUL-containing files with non-allowlisted extensions are rejected fail-closed.
 */
export function classifySkillBlob(path: string, data: Buffer, executable = false): SkillFileInput {
  assertSafeSkillFilePath(path, path);
  if (data.length > SKILL_MAX_FILE_BYTES) {
    throw Object.assign(new HttpError(400, 'skill_file_too_large', path), {
      detail: `${path} 超过单文件 512 KiB 上限（${data.length} 字节）。`,
    });
  }
  const hasNul = data.includes(0);
  if (!hasNul) {
    try {
      const content = utf8Decoder.decode(data);
      return { path, content, encoding: 'utf8', ...(executable ? { executable: true } : {}) };
    } catch {
      // Invalid UTF-8 byte sequence: fall through to controlled asset check.
    }
  }
  if (!isControlledAssetPath(path)) {
    throw Object.assign(new HttpError(400, 'invalid_skill_file', path), {
      detail: `${path} 不是普通文本或受控资源文件（仅支持 UTF-8 文本及常见图片/PDF/字体等受控静态资源）。`,
    });
  }
  return { path, content: data.toString('base64'), encoding: 'base64' };
}

export function validateSkillFiles(
  rawFiles: unknown,
  options: { redact?: (text: string) => string; field?: string } = {},
): { name: string; description: string; files: SkillVersionFile[]; file_count: number; total_bytes: number; content_hash: string } {
  const field = options.field ?? 'files';
  if (!Array.isArray(rawFiles) || !rawFiles.length) {
    throw Object.assign(new HttpError(400, 'invalid_skill_files', field), { detail: 'Skill 至少须包含 SKILL.md 文件。' });
  }
  if (rawFiles.length > SKILL_MAX_FILES) {
    throw Object.assign(new HttpError(400, 'too_many_skill_files', field), {
      detail: `单个 Skill 最多包含 ${SKILL_MAX_FILES} 个文件（当前 ${rawFiles.length} 个）。`,
    });
  }

  const seen = new Set<string>();
  const normalized: SkillVersionFile[] = [];
  let totalBytes = 0;

  for (let i = 0; i < rawFiles.length; i++) {
    const rawItem = rawFiles[i];
    const itemField = `${field}[${i}]`;
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) { fail(400, 'invalid_skill_file', itemField); throw new Error('unreachable'); }
    const item = rawItem as Record<string, unknown>;
    for (const key of Object.keys(item)) {
      if (!['path', 'content', 'encoding', 'executable'].includes(key)) fail(400, 'unknown_field', `${itemField}.${key}`);
    }
    const path = assertSafeSkillFilePath(item.path, `${itemField}.path`);
    if (seen.has(path)) fail(400, 'duplicate_skill_file', `${itemField}.path`);
    seen.add(path);

    const encoding: SkillFileEncoding = item.encoding === undefined ? 'utf8'
      : item.encoding === 'utf8' || item.encoding === 'base64' ? item.encoding
      : fail(400, 'invalid_skill_file', `${itemField}.encoding`);
    if (typeof item.content !== 'string') { fail(400, 'invalid_skill_file', `${itemField}.content`); throw new Error('unreachable'); }
    const rawContent: string = item.content;
    if (item.executable !== undefined && typeof item.executable !== 'boolean') fail(400, 'invalid_skill_file', `${itemField}.executable`);

    if (encoding === 'base64') {
      if (path === 'SKILL.md' || !isControlledAssetPath(path)) {
        throw Object.assign(new HttpError(400, 'invalid_skill_file', `${itemField}.encoding`), {
          detail: `${path} 不允许以 base64 二进制资源存储。`,
        });
      }
      const compact = rawContent.replace(/\s+/g, '');
      if (!BASE64_PATTERN.test(compact)) {
        throw Object.assign(new HttpError(400, 'invalid_skill_file', `${itemField}.content`), {
          detail: `${path} 的 base64 内容无效。`,
        });
      }
      const raw = Buffer.from(compact, 'base64');
      if (raw.length > SKILL_MAX_FILE_BYTES) {
        throw Object.assign(new HttpError(400, 'skill_file_too_large', `${itemField}.content`), {
          detail: `${path} 超过单文件 512 KiB 上限（${raw.length} 字节）。`,
        });
      }
      totalBytes += raw.length;
      if (totalBytes > SKILL_MAX_TOTAL_BYTES) {
        throw Object.assign(new HttpError(400, 'skill_file_too_large', field), {
          detail: `单个 Skill 总大小超过 8 MiB 上限。`,
        });
      }
      normalized.push({
        path,
        sha256: sha256Buffer(raw),
        bytes: raw.length,
        encoding: 'base64',
        content: raw.toString('base64'),
      });
    } else {
      if (rawContent.includes('\0')) {
        throw Object.assign(new HttpError(400, 'invalid_skill_file', `${itemField}.content`), {
          detail: `${path} 不是有效文本文件（含 NUL 字节）。`,
        });
      }
      const content = options.redact ? options.redact(rawContent) : rawContent;
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > SKILL_MAX_FILE_BYTES) {
        throw Object.assign(new HttpError(400, 'skill_file_too_large', `${itemField}.content`), {
          detail: `${path} 超过单文件 512 KiB 上限（${bytes} 字节）。`,
        });
      }
      totalBytes += bytes;
      if (totalBytes > SKILL_MAX_TOTAL_BYTES) {
        throw Object.assign(new HttpError(400, 'skill_file_too_large', field), {
          detail: `单个 Skill 总大小超过 8 MiB 上限。`,
        });
      }
      normalized.push({
        path,
        sha256: sha256Text(content),
        bytes,
        encoding: 'utf8',
        content,
        ...(item.executable ? { executable: true } : {}),
      });
    }
  }

  const ancestorDirs = new Set<string>();
  for (const path of seen) {
    const parts = path.split('/');
    for (let depth = 1; depth < parts.length; depth++) {
      ancestorDirs.add(parts.slice(0, depth).join('/'));
    }
  }
  for (const path of seen) {
    if (ancestorDirs.has(path)) {
      throw Object.assign(new HttpError(400, 'invalid_skill_file', path), {
        detail: `${path} 同时作为文件路径和目录前缀出现，不能并存。`,
      });
    }
  }

  const entry = normalized.find(file => file.path === 'SKILL.md');
  if (!entry || entry.encoding !== 'utf8') {
    throw Object.assign(new HttpError(400, 'invalid_skill_frontmatter', 'SKILL.md'), {
      detail: 'Skill 根目录必须包含标准 SKILL.md 文件。',
    });
  }
  const { name, description } = parseStrictSkillFrontmatter(entry.content, 'SKILL.md');
  normalized.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const contentHash = sha256Text(JSON.stringify(normalized.map(file => ({
    path: file.path,
    sha256: file.sha256,
    bytes: file.bytes,
    encoding: file.encoding,
    executable: Boolean(file.executable),
  }))));

  return {
    name,
    description,
    files: normalized,
    file_count: normalized.length,
    total_bytes: totalBytes,
    content_hash: contentHash,
  };
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function parseStoredFiles(raw: unknown): SkillVersionFile[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item: any) => ({
      path: String(item.path),
      sha256: String(item.sha256),
      bytes: Number(item.bytes),
      encoding: item.encoding === 'base64' ? 'base64' : 'utf8',
      content: String(item.content ?? ''),
      ...(item.executable ? { executable: true } : {}),
    }));
  } catch {
    return [];
  }
}

function stripFileContent(files: SkillVersionFile[]): SkillVersionFileSummary[] {
  return files.map(({ content: _content, ...rest }) => rest);
}

export function stripSkillVersionContent(version: SkillVersionDetail): SkillVersionSummary {
  return { ...version, files: stripFileContent(version.files) };
}

function toSkillSummary(row: Row, latestVersionRow?: Row): SkillSummary {
  const origin = String(row.origin) as SkillOrigin;
  const ownerPrincipalId = row.owner_principal_id == null ? null : String(row.owner_principal_id);
  return {
    id: String(row.id),
    scope_kind: String(row.scope_kind) as SkillScopeKind,
    repository_id: row.repository_id == null ? null : String(row.repository_id),
    ...(ownerPrincipalId !== null ? { owner_principal_id: ownerPrincipalId } : {}),
    slug: String(row.slug),
    origin,
    name: String(row.name),
    description: String(row.description ?? ''),
    latest_version: Number(row.latest_version ?? 0),
    latest_content_hash: String(latestVersionRow?.content_hash ?? ''),
    file_count: Number(latestVersionRow?.file_count ?? 0),
    total_bytes: Number(latestVersionRow?.total_bytes ?? 0),
    source_path: row.source_path == null ? null : String(row.source_path),
    source_meta: parseJsonObject(latestVersionRow?.source_meta),
    can_edit: origin === 'console' || origin === 'personal',
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    created_by: row.created_by == null ? null : String(row.created_by),
    updated_by: row.updated_by == null ? null : String(row.updated_by),
  };
}

function toVersionSummary(row: Row): SkillVersionSummary {
  return {
    skill_id: String(row.skill_id),
    version: Number(row.version),
    name: String(row.name),
    description: String(row.description ?? ''),
    content_hash: String(row.content_hash),
    file_count: Number(row.file_count),
    total_bytes: Number(row.total_bytes),
    source_meta: parseJsonObject(row.source_meta),
    files: stripFileContent(parseStoredFiles(row.files)),
    created_at: String(row.created_at),
    created_by: row.created_by == null ? null : String(row.created_by),
  };
}

function toVersionDetail(row: Row): SkillVersionDetail {
  return {
    skill_id: String(row.skill_id),
    version: Number(row.version),
    name: String(row.name),
    description: String(row.description ?? ''),
    content_hash: String(row.content_hash),
    file_count: Number(row.file_count),
    total_bytes: Number(row.total_bytes),
    source_meta: parseJsonObject(row.source_meta),
    files: parseStoredFiles(row.files),
    created_at: String(row.created_at),
    created_by: row.created_by == null ? null : String(row.created_by),
  };
}

async function checkBaselineFreeze(store: Store, id: string, exempt?: string): Promise<void> {
  const [frozen] = await store.pg.sql`SELECT id FROM skill_candidates WHERE skill_id=${id} AND status='evaluating'
    AND id IS DISTINCT FROM ${exempt ?? null} ORDER BY created_at, id LIMIT 1`;
  if (frozen) fail(409, 'skill_baseline_frozen', 'id', { candidate_id: String(frozen.id) });
}

async function upsertSkillVersion(
  store: Store,
  params: {
    id: string;
    scope_kind: SkillScopeKind;
    repository_id: string | null;
    owner_principal_id?: string | null;
    slug: string;
    origin: SkillOrigin;
    source_path: string | null;
    source_meta: Record<string, unknown>;
    validated: ReturnType<typeof validateSkillFiles>;
    actor: string;
    expectedVersion?: number;
    /** Candidate the promotion gate is currently resolving: its own `evaluating` status lifts the freeze for exactly this write. */
    freezeExemptCandidateId?: string;
    createOnly?: boolean;
  },
): Promise<{ skill: SkillSummary; version: SkillVersionDetail; created: boolean; newSkill: boolean }> {
  const { id, scope_kind, repository_id, owner_principal_id = null, slug, origin, source_path, source_meta, validated, actor, expectedVersion, createOnly } = params;
  return store.pg.transaction(async sql => {
    if (repository_id !== null) await lockProjectConfiguration(sql, repository_id);
    else if (owner_principal_id !== null) await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'personal-skill:' + owner_principal_id + ':' + slug}, 0))`;
    else await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'builtin-skill:' + id}, 0))`;
    const [existing] = await sql`SELECT * FROM skills WHERE id=${id} FOR UPDATE`;
    if (!existing && expectedVersion !== undefined) return fail(404, 'skill_not_found');
    if (existing && createOnly) return fail(409, 'skill_already_exists', 'slug');
    const latest = Number(existing?.latest_version ?? 0);
    if (expectedVersion !== undefined && expectedVersion !== latest)
      return fail(409, 'skill_revision_conflict', 'expected_version', { current_version: latest });
    if (existing) {
      const [previous] = await sql`SELECT * FROM skill_versions WHERE skill_id=${id} AND version=${latest}`;
      if (previous && previous.content_hash === validated.content_hash)
        return { skill: toSkillSummary(oldRow(existing), oldRow(previous)), version: toVersionDetail(oldRow(previous)), created: false, newSkill: false };
    }
    if (existing && scope_kind !== 'personal') await checkBaselineFreeze(store, id, params.freezeExemptCandidateId);
    // Rollback moves the pointer but keeps history. Allocate above every retained version.
    const [history] = await sql`SELECT max(version) AS highest FROM skill_versions WHERE skill_id=${id}`;
    const now = nowIso(), version = Number(history?.highest ?? 0) + 1;
    const values = { id, scope_kind, repository_id, owner_principal_id, slug, origin, name: validated.name, description: validated.description,
      latest_version: version, source_path: source_path ?? existing?.source_path ?? null, created_at: existing?.created_at ?? now, updated_at: now,
      created_by: existing ? existing.created_by : actor, updated_by: actor };
    const [skill] = await sql`INSERT INTO skills ${sql(values)} ON CONFLICT(id) DO UPDATE SET
      name=excluded.name,description=excluded.description,latest_version=excluded.latest_version,
      source_path=excluded.source_path,updated_at=excluded.updated_at,updated_by=excluded.updated_by RETURNING *`;
    const [inserted] = await sql`INSERT INTO skill_versions
      (skill_id,version,name,description,content_hash,files,file_count,total_bytes,source_meta,created_at,created_by)
      VALUES(${id},${version},${validated.name},${validated.description},${validated.content_hash},${JSON.stringify(validated.files)},
        ${validated.file_count},${validated.total_bytes},${JSON.stringify(source_meta)},${now},${actor}) RETURNING *`;
    return { skill: toSkillSummary(oldRow(skill!), oldRow(inserted!)), version: toVersionDetail(oldRow(inserted!)), created: true, newSkill: !existing };
  });
}

interface PreparedBuiltinSkill {
  slug: string;
  id: string;
  validated: ReturnType<typeof validateSkillFiles>;
  sourceRevision: string | null;
}

let cachedDefaultBuiltins: PreparedBuiltinSkill[] | null = null;

function loadDefaultBuiltins(strict: boolean): { items: PreparedBuiltinSkill[]; scanned: number; errors: { slug: string; error: string }[] } {
  if (!strict && cachedDefaultBuiltins) {
    return { items: cachedDefaultBuiltins, scanned: cachedDefaultBuiltins.length, errors: [] };
  }
  const slugs = listBuiltinSkillSlugs();
  const items: PreparedBuiltinSkill[] = [];
  const errors: { slug: string; error: string }[] = [];
  for (const slug of slugs) {
    try {
      const id = builtinSkillId(slug);
      const rawEntries = readBuiltinSkillDirectory(slug);
      const inputs = rawEntries.map(entry => classifySkillBlob(entry.path, entry.data, entry.executable));
      const validated = validateSkillFiles(inputs, { field: `builtin:${slug}` });
      const sourcesEntry = rawEntries.find(e => e.path === 'SOURCES.json');
      let sourceRevision: string | null = null;
      if (sourcesEntry) {
        try {
          const parsed = JSON.parse(sourcesEntry.data.toString('utf8'));
          if (typeof parsed?.revision === 'string' && parsed.revision) sourceRevision = parsed.revision;
        } catch {}
      }
      items.push({ slug, id, validated, sourceRevision });
    } catch (error) {
      if (strict) throw error;
      const code = error instanceof HttpError ? error.code : (error instanceof Error ? error.message : String(error));
      errors.push({ slug, error: code });
      console.warn(`[skill-library] skipped invalid built-in skill "${slug}": ${code}`);
    }
  }
  if (!errors.length) cachedDefaultBuiltins = items;
  return { items, scanned: slugs.length, errors };
}

/**
 * Scans the built-in `skills/` directory (respecting `BOT_SKILLS_DIR` or explicit override) and registers new immutable
 * versions whenever a skill is new or its content hash changed. Existing versions are never modified or removed.
 */
export async function syncBuiltinSkills(
  store: Store,
  options: { root?: string | URL; imageTag?: string | null; actor?: string; strict?: boolean } = {},
): Promise<{ scanned: number; created: number; updated: number; unchanged: number; skills: SkillSummary[]; errors: { slug: string; error: string }[] }> {
  const actor = options.actor ?? 'system:builtin';
  const imageTag = options.imageTag !== undefined ? options.imageTag : (process.env.BOT_IMAGE_TAG?.trim() || null);
  const useDefaultCache = options.root === undefined && !process.env.BOT_SKILLS_DIR?.trim();

  let prepared: PreparedBuiltinSkill[];
  let scanned: number;
  let errors: { slug: string; error: string }[];

  if (useDefaultCache) {
    const loaded = loadDefaultBuiltins(Boolean(options.strict));
    prepared = loaded.items;
    scanned = loaded.scanned;
    errors = loaded.errors;
  } else {
    const slugs = listBuiltinSkillSlugs(options.root);
    scanned = slugs.length;
    prepared = [];
    errors = [];
    for (const slug of slugs) {
      try {
        const id = builtinSkillId(slug);
        const rawEntries = readBuiltinSkillDirectory(slug, options.root);
        const inputs = rawEntries.map(entry => classifySkillBlob(entry.path, entry.data, entry.executable));
        const validated = validateSkillFiles(inputs, { field: `builtin:${slug}` });
        const sourcesEntry = rawEntries.find(e => e.path === 'SOURCES.json');
        let sourceRevision: string | null = null;
        if (sourcesEntry) {
          try {
            const parsed = JSON.parse(sourcesEntry.data.toString('utf8'));
            if (typeof parsed?.revision === 'string' && parsed.revision) sourceRevision = parsed.revision;
          } catch {}
        }
        prepared.push({ slug, id, validated, sourceRevision });
      } catch (error) {
        if (options.strict) throw error;
        const code = error instanceof HttpError ? error.code : (error instanceof Error ? error.message : String(error));
        errors.push({ slug, error: code });
        console.warn(`[skill-library] skipped invalid built-in skill "${slug}": ${code}`);
      }
    }
  }

  let created = 0, updated = 0, unchanged = 0;
  const skills: SkillSummary[] = [];

  // Fast batch path for fresh databases (no existing built-in skills): registers every validated built-in skill in one
  // transaction instead of N serial transactions + a full catalog reload query.
  if (useDefaultCache && prepared.length > 0 && errors.length === 0) {
    const batch = await store.pg.transaction(async sql => {
      const lockKeys = prepared.map(item => `builtin-skill:${item.id}`).sort();
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(k, 0)) FROM unnest(${lockKeys}::text[]) AS k`;
      const [existing] = await sql`SELECT 1 FROM skills WHERE scope_kind = 'builtin' LIMIT 1`;
      if (existing) return null;
      const now = nowIso();
      const skillRows = prepared.map(item => ({
        id: item.id,
        scope_kind: 'builtin',
        repository_id: null,
        slug: item.slug,
        origin: 'builtin',
        name: item.validated.name,
        description: item.validated.description,
        latest_version: 1,
        source_path: `skills/${item.slug}`,
        created_at: now,
        updated_at: now,
        created_by: actor,
        updated_by: actor,
      }));
      const versionRows = prepared.map(item => {
        const sourceMeta: Record<string, unknown> = {
          ...(imageTag ? { image_tag: imageTag } : {}),
          ...(item.sourceRevision ? { source_revision: item.sourceRevision } : {}),
        };
        return {
          skill_id: item.id,
          version: 1,
          name: item.validated.name,
          description: item.validated.description,
          content_hash: item.validated.content_hash,
          files: JSON.stringify(item.validated.files),
          file_count: item.validated.file_count,
          total_bytes: item.validated.total_bytes,
          source_meta: JSON.stringify(sourceMeta),
          created_at: now,
          created_by: actor,
        };
      });
      const [insertedSkills, insertedVersions] = await Promise.all([
        sql`INSERT INTO skills ${sql(skillRows)} RETURNING *`,
        sql`INSERT INTO skill_versions ${sql(versionRows)} RETURNING *`,
      ]);
      return { insertedSkills, insertedVersions };
    });
    if (batch) {
      const versionBySkill = new Map(batch.insertedVersions.map(v => [String(v.skill_id), oldRow(v)]));
      const catalog = new Map<string, BuiltinSkillEntry>();
      for (const rawSkill of batch.insertedSkills) {
        const sRow = oldRow(rawSkill), vRow = versionBySkill.get(String(sRow.id))!;
        const entry: BuiltinSkillEntry = { skill: toSkillSummary(sRow, vRow), version: toVersionDetail(vRow) };
        catalog.set(String(sRow.id), entry);
        skills.push(entry.skill);
      }
      builtinCatalogs.set(store, { generation: ++builtinCatalogGeneration, skills: catalog });
      return { scanned, created: prepared.length, updated: 0, unchanged: 0, skills, errors };
    }
  }

  for (const item of prepared) {
    const sourceMeta: Record<string, unknown> = {
      ...(imageTag ? { image_tag: imageTag } : {}),
      ...(item.sourceRevision ? { source_revision: item.sourceRevision } : {}),
    };
    let res: Awaited<ReturnType<typeof upsertSkillVersion>>;
    try {
      res = await upsertSkillVersion(store, {
        id: item.id,
        scope_kind: 'builtin',
        repository_id: null,
        slug: item.slug,
        origin: 'builtin',
        source_path: `skills/${item.slug}`,
        source_meta: sourceMeta,
        validated: item.validated,
        actor,
      });
    } catch (error) {
      if (!(error instanceof HttpError && error.code === 'skill_baseline_frozen')) throw error;
      errors.push({ slug: item.slug, error: error.code });
      console.warn(`[skill-library] kept frozen baseline for built-in skill "${item.slug}": ${error.code}`);
      continue;
    }
    skills.push(res.skill);
    if (res.created) {
      if (!res.newSkill) updated++;
      else created++;
    } else {
      unchanged++;
    }
  }
  await loadBuiltinSkillCatalog(store);
  return { scanned, created, updated, unchanged, skills, errors };
}

/** A built-in skill's latest version, as `readSkillVersion` reads it. */
export interface BuiltinSkillEntry { skill: SkillSummary; version: SkillVersionDetail }
/** One skill version as bundle resolution reads it; the reader throws 404 skill_not_found / skill_version_not_found. */
export type ResolvedSkillVersion = BuiltinSkillEntry;
const builtinCatalogs = new WeakMap<Store, { generation: number; skills: Map<string, BuiltinSkillEntry> }>();
let builtinCatalogGeneration = 0;
/**
 * Reads the latest version of every built-in skill into memory. Built-in skills change only when a control plane
 * registers the packaged `skills/` at start (syncBuiltinSkills, which reloads this), so the synchronous readers of the
 * defaults (`defaultRoles`, upgrade notices, service-role skill refs) look them up here instead of a copy of the table.
 */
export async function loadBuiltinSkillCatalog(store: Store): Promise<void> {
  const rows = await store.pg.outside(() => store.pg.sql`SELECT s.id, s.scope_kind, s.repository_id, s.slug, s.origin, s.name, s.description,
      s.latest_version, s.source_path, s.created_at, s.updated_at, s.created_by, s.updated_by, v.version AS v_version, v.name AS v_name,
      v.description AS v_description, v.content_hash AS v_content_hash, v.files AS v_files, v.file_count AS v_file_count,
      v.total_bytes AS v_total_bytes, v.source_meta AS v_source_meta, v.created_at AS v_created_at, v.created_by AS v_created_by
    FROM skills s JOIN skill_versions v ON v.skill_id = s.id AND v.version = s.latest_version WHERE s.scope_kind = 'builtin'`);
  const skills = new Map<string, BuiltinSkillEntry>();
  for (const row of rows.map(item => oldRow(item))) {
    const version = Object.fromEntries(Object.entries(row).filter(([key]) => key.startsWith('v_')).map(([key, value]) => [key.slice(2), value]));
    skills.set(String(row.id), { skill: toSkillSummary(row, version), version: toVersionDetail({ ...version, skill_id: row.id }) });
  }
  builtinCatalogs.set(store, { generation: ++builtinCatalogGeneration, skills });
}
/** The latest version of built-in skill `id` from the catalog the store loaded; undefined when not registered. */
export function builtinSkillEntry(store: Store, id: string): BuiltinSkillEntry | undefined {
  return builtinCatalogs.get(store)?.skills.get(id);
}
/** Every built-in skill's latest version (see builtinSkillEntry). */
export function builtinSkillEntries(store: Store): BuiltinSkillEntry[] {
  return [...builtinCatalogs.get(store)?.skills.values() ?? []];
}
/** Changes whenever the catalog is read again: what a cache of defaults built from it is keyed on. */
export const builtinSkillGeneration = (store: Store): number => builtinCatalogs.get(store)?.generation ?? 0;

/** Skill `skillId` when visible to `repositoryId` (built-in or this project's own). */
async function readVisibleSkill(store: Store, repositoryId: string, skillId: string): Promise<Row | undefined> {
  if (!SKILL_ID_PATTERN.test(skillId)) return;
  const [row] = await store.pg.sql`SELECT * FROM skills WHERE id=${skillId} AND (repository_id=${repositoryId} OR scope_kind='builtin')`;
  return row ? oldRow(row) : undefined;
}

export async function readSkillVersion(store: Store, repositoryId: string, skillId: string, version: number) {
  const row = await readVisibleSkill(store, repositoryId, skillId);
  if (!row) return fail(404, 'skill_not_found');
  if (!Number.isSafeInteger(version) || version < 1) return fail(400, 'invalid_skill_version', 'version');
  const rows = await store.pg.sql`SELECT * FROM skill_versions WHERE skill_id=${skillId}
    AND version IN (${version},${Number(row.latest_version)})`;
  const chosen = rows.find(item => Number(item.version) === version);
  if (!chosen) return fail(404, 'skill_version_not_found');
  const latest = rows.find(item => Number(item.version) === Number(row.latest_version));
  return { skill: toSkillSummary(row, latest ? oldRow(latest) : undefined), version: toVersionDetail(oldRow(chosen)) };
}

/** Lists all skills visible to `repositoryId` (built-in + this project's own repository/console skills). */
export async function listSkills(
  store: Store,
  repositoryId: string,
  options: { origin?: SkillOrigin; query?: string; include_builtin?: boolean; offset?: number; limit?: number } = {},
): Promise<{ skills: SkillSummary[]; total: number; next_offset: number | null }> {
  const sql = store.pg.sql;
  const q = options.query?.trim().toLowerCase();
  const pattern = q ? `%${q.replace(/[%_\\]/g, ch => '\\' + ch)}%` : null;
  const where = sql`${options.include_builtin === false ? sql`s.scope_kind='project' AND s.repository_id=${repositoryId}`
      : sql`(s.scope_kind='builtin' OR (s.scope_kind='project' AND s.repository_id=${repositoryId}))`}
    ${options.origin ? sql`AND s.origin=${options.origin}` : sql``}
    ${pattern ? sql`AND (lower(s.slug) LIKE ${pattern} ESCAPE '\\' OR lower(s.name) LIKE ${pattern} ESCAPE '\\' OR lower(s.description) LIKE ${pattern} ESCAPE '\\')` : sql``}`;
  const [count] = await sql`SELECT count(*)::int AS n FROM skills s WHERE ${where}`;
  const total = Number(count?.n ?? 0);
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const rows = await sql`SELECT s.*, v.content_hash AS v_content_hash, v.file_count AS v_file_count, v.total_bytes AS v_total_bytes, v.source_meta AS v_source_meta
    FROM skills s LEFT JOIN skill_versions v ON v.skill_id = s.id AND v.version = s.latest_version
    WHERE ${where}
    ORDER BY (CASE s.origin WHEN 'builtin' THEN 0 WHEN 'repository' THEN 1 ELSE 2 END), s.slug COLLATE "C", s.id COLLATE "C"
    LIMIT ${limit} OFFSET ${offset}`;
  const skills = rows.map(item => oldRow(item)).map(row => toSkillSummary(row, {
    content_hash: row.v_content_hash,
    file_count: row.v_file_count,
    total_bytes: row.v_total_bytes,
    source_meta: row.v_source_meta,
  }));
  return { skills, total, next_offset: offset + skills.length < total ? offset + skills.length : null };
}

/** Reads one visible skill with its requested (or latest) immutable version and version history. */
export async function getSkill(
  store: Store,
  repositoryId: string,
  skillId: string,
  options: { version?: number; include_content?: boolean } = {},
): Promise<{ skill: SkillSummary; version: SkillVersionDetail | SkillVersionSummary; versions: SkillVersionSummary[] }> {
  const row = await readVisibleSkill(store, repositoryId, skillId);
  if (!row) fail(404, 'skill_not_found');
  const latestNum = Number(row!.latest_version);
  const targetVersion = options.version ?? latestNum;
  if (!Number.isSafeInteger(targetVersion) || targetVersion < 1) fail(400, 'invalid_skill_version', 'version');
  const sql = store.pg.sql;
  const [picked, history] = await Promise.all([
    sql`SELECT * FROM skill_versions WHERE skill_id=${skillId} AND version IN (${latestNum},${targetVersion})`,
    sql`SELECT * FROM skill_versions WHERE skill_id=${skillId} ORDER BY version DESC LIMIT 50`,
  ]);
  const rows = picked.map(item => oldRow(item));
  const latestRow = rows.find(item => Number(item.version) === latestNum);
  const targetRow = rows.find(item => Number(item.version) === targetVersion);
  if (!targetRow) fail(404, 'skill_version_not_found');
  return {
    skill: toSkillSummary(row!, latestRow),
    version: options.include_content === false ? toVersionSummary(targetRow!) : toVersionDetail(targetRow!),
    versions: history.map(item => toVersionSummary(oldRow(item))),
  };
}

/** Lists paginated immutable versions of one visible skill. */
export async function listSkillVersions(
  store: Store,
  repositoryId: string,
  skillId: string,
  options: { offset?: number; limit?: number } = {},
): Promise<{ skill_id: string; versions: SkillVersionSummary[]; total: number; next_offset: number | null }> {
  const row = await readVisibleSkill(store, repositoryId, skillId);
  if (!row) fail(404, 'skill_not_found');
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const sql = store.pg.sql;
  const [count] = await sql`SELECT count(*)::int AS n FROM skill_versions WHERE skill_id=${skillId}`;
  const total = Number(count?.n ?? 0);
  const rows = await sql`SELECT * FROM skill_versions WHERE skill_id=${skillId} ORDER BY version DESC LIMIT ${limit} OFFSET ${offset}`;
  const versions = rows.map(item => toVersionSummary(oldRow(item)));
  return { skill_id: skillId, versions, total, next_offset: offset + versions.length < total ? offset + versions.length : null };
}

/**
 * Resolves exact immutable files of one `(skill_id, version)` visible to `repositoryId` (built-in or project-owned).
 * Throws `404 skill_not_found` / `skill_version_not_found` on missing or cross-project references.
 */
export const getSkillVersion = readSkillVersion;

/** Converts a versioned skill's files into `SkillStoreFile[]` rooted at `<slug>/...` for `materializeSkillSet`. */
export function toSkillStoreFiles(slug: string, files: SkillVersionFile[], prefix = ''): SkillStoreFile[] {
  const base = prefix ? `${prefix.replace(/\/+$/, '')}/${slug}` : slug;
  return files.map(file => ({
    path: `${base}/${file.path}`,
    content: file.content,
    sha256: file.sha256,
    bytes: file.bytes,
    encoding: file.encoding,
    ...(file.executable ? { executable: true } : {}),
  }));
}

/** Creates a new console-authored project skill (v1) with strict `SKILL.md` frontmatter and secret redaction. */
export async function createConsoleSkill(
  store: Store,
  repositoryId: string,
  input: { slug: unknown; files: unknown },
  actor: string,
): Promise<{ skill: SkillSummary; version: SkillVersionDetail; created: boolean }> {
  if (typeof input.slug !== 'string' || !SKILL_SLUG_PATTERN.test(input.slug)) {
    fail(400, 'invalid_skill_slug', 'slug');
  }
  const slug = input.slug as string;
  const id = projectSkillId('console', repositoryId, slug);
  const redactor = configuredRedactor(store);
  const validated = validateSkillFiles(input.files, { redact: value => redactor.text(value), field: 'files' });
  const { newSkill: _newSkill, ...result } = await upsertSkillVersion(store, {
    id,
    scope_kind: 'project',
    repository_id: repositoryId,
    slug,
    origin: 'console',
    source_path: null,
    source_meta: { origin: 'console' },
    validated,
    actor,
    createOnly: true,
  });
  store.audit(actor, 'skill.created', `${id}@${result.version.version}`, repositoryId);
  return result;
}

/** Saves an edit to a console-authored project skill, minting a new immutable version when content changes. */
export async function updateConsoleSkill(
  store: Store,
  repositoryId: string,
  skillId: string,
  input: { expected_version: unknown; files: unknown },
  actor: string,
): Promise<{ skill: SkillSummary; version: SkillVersionDetail; created: boolean }> {
  const row = await readVisibleSkill(store, repositoryId, skillId);
  if (!row) fail(404, 'skill_not_found');
  if (String(row!.origin) !== 'console') {
    fail(403, 'skill_read_only', 'id', { origin: String(row!.origin) });
  }
  if (!Number.isSafeInteger(input.expected_version) || Number(input.expected_version) < 1) {
    fail(400, 'expected_version_required', 'expected_version');
  }
  const redactor = configuredRedactor(store);
  const validated = validateSkillFiles(input.files, { redact: value => redactor.text(value), field: 'files' });
  const { newSkill: _newSkill, ...result } = await upsertSkillVersion(store, {
    id: skillId,
    scope_kind: 'project',
    repository_id: repositoryId,
    slug: String(row!.slug),
    origin: 'console',
    source_path: null,
    source_meta: { origin: 'console' },
    validated,
    actor,
    expectedVersion: Number(input.expected_version),
  });
  if (result.created) {
    store.audit(actor, 'skill.updated', `${skillId}@${result.version.version}`, repositoryId);
  }
  return result;
}

/**
 * Promotes a validated candidate proposal as the skill's next immutable version: the write half of
 * the promotion gate (src/roles/skill-promotion.ts), which owns the decision — this function only
 * materializes it. The proposal files must already be validated in the library's skill-relative
 * shape; `expectedVersion` pins the write to the candidate's snapshotted baseline so a skill that
 * moved after the pairing started cannot be bumped on stale evidence, and `freezeExemptCandidateId`
 * lifts the baseline freeze for exactly the candidate being resolved (every other still-evaluating
 * candidate keeps refusing the bump).
 */
export async function promoteSkillCandidateVersion(
  store: Store,
  repositoryId: string,
  skillId: string,
  params: {
    validated: ReturnType<typeof validateSkillFiles>;
    expectedVersion: number;
    sourceMeta: Record<string, unknown>;
    freezeExemptCandidateId: string;
    actor: string;
  },
): Promise<{ skill: SkillSummary; version: SkillVersionDetail; created: boolean }> {
  const row = await readVisibleSkill(store, repositoryId, skillId);
  if (!row) fail(404, 'skill_not_found');
  return upsertSkillVersion(store, {
    id: skillId,
    scope_kind: String(row!.scope_kind) as SkillScopeKind,
    repository_id: row!.repository_id == null ? null : String(row!.repository_id),
    slug: String(row!.slug),
    origin: String(row!.origin) as SkillOrigin,
    source_path: row!.source_path == null ? null : String(row!.source_path),
    source_meta: params.sourceMeta,
    validated: params.validated,
    actor: params.actor,
    expectedVersion: params.expectedVersion,
    freezeExemptCandidateId: params.freezeExemptCandidateId,
  });
}

/** Whether any role's direct `skill_refs` or legacy library bundle in a stored role configuration references `skillId`. */
function configReferencesSkill(raw: unknown, skillId: string): boolean {
  if (typeof raw !== 'string' || !raw) return false;
  try {
    const config = JSON.parse(raw);
    if (Array.isArray(config?.roles) && config.roles.some((role: any) =>
      Array.isArray(role?.skill_refs)
      && role.skill_refs.some((ref: any) => ref?.skill_id === skillId))) {
      return true;
    }
    if (!Array.isArray(config?.skills)) return false;
    return config.skills.some((bundle: any) =>
      bundle?.source?.type === 'library'
      && Array.isArray(bundle.source.items)
      && bundle.source.items.some((item: any) => item?.skill_id === skillId));
  } catch {
    return false;
  }
}

/** Deletes a project-owned skill that is not referenced by the active role configuration. */
export async function deleteProjectSkill(
  store: Store,
  repositoryId: string,
  skillId: string,
  expectedVersion: unknown,
  actor: string,
): Promise<{ deleted: true; id: string }> {
  const row = await readVisibleSkill(store, repositoryId, skillId);
  if (!row) fail(404, 'skill_not_found');
  if (String(row!.scope_kind) !== 'project') fail(403, 'skill_read_only', 'id');
  if (!Number.isSafeInteger(expectedVersion) || Number(expectedVersion) < 1) {
    fail(400, 'expected_version_required', 'expected_version');
  }
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const [current] = await sql`SELECT latest_version FROM skills WHERE id=${skillId} AND repository_id=${repositoryId} FOR UPDATE`;
    if (!current) return fail(404, 'skill_not_found');
    if (Number(current.latest_version) !== Number(expectedVersion))
      return fail(409, 'skill_revision_conflict', 'expected_version', { current_version: Number(current.latest_version) });
    const [head] = await sql`SELECT config FROM role_config_heads WHERE repository_id=${repositoryId}`;
    await checkBaselineFreeze(store, skillId);
    if (configReferencesSkill(head?.config, skillId)) return fail(409, 'skill_in_use', 'id');
    await sql`DELETE FROM skill_versions WHERE skill_id=${skillId}`;
    await sql`DELETE FROM skills WHERE id=${skillId} AND repository_id=${repositoryId}`;
    store.audit(actor, 'skill.deleted', skillId, repositoryId);
    return { deleted: true as const, id: skillId };
  });
}

/**
 * Lists discoverable skills from a repository's verified trusted rule cache (`trustedCachedRuleFiles`),
 * annotated with whether each directory is already imported in the project skill library.
 */
export async function listTrustedCacheRepositorySkills(
  store: Store,
  repositoryId: string,
): Promise<{ commit: string; updated_at: string; skills: DiscoveredRepositorySkill[] } | null> {
  const cached = await trustedCachedRuleFiles(store, repositoryId);
  if (!cached) return null;
  const entryPaths = Object.keys(cached.files).filter(skillEntryPath).sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  const claimed = new Set<string>();
  const importedByPath = new Map<string, { id: string; latest_version: number }>();
  const importedById = new Map<string, { id: string; latest_version: number }>();
  for (const row of await store.pg.sql`SELECT id,source_path,latest_version FROM skills WHERE repository_id=${repositoryId} AND origin='repository'`) {
    const imported = { id: String(row.id), latest_version: Number(row.latest_version) };
    importedById.set(imported.id, imported);
    if (row.source_path) importedByPath.set(String(row.source_path), imported);
  }
  const discovered: DiscoveredRepositorySkill[] = [];
  for (const entryPath of entryPaths) {
    const dir = entryPath.slice(0, -'/SKILL.md'.length);
    const prefix = dir + '/';
    let fileCount = 0, totalBytes = 0;
    for (const [path, content] of Object.entries(cached.files)) {
      if (claimed.has(path) || !path.startsWith(prefix)) continue;
      claimed.add(path);
      fileCount++;
      totalBytes += Buffer.byteLength(String(content), 'utf8');
    }
    const slug = deriveSkillSlug(dir);
    let name = slug, description = '';
    try {
      const parsed = parseStrictSkillFrontmatter(String(cached.files[entryPath] ?? ''), entryPath);
      name = parsed.name;
      description = parsed.description;
    } catch {
      const fallbackDesc = String(cached.files[entryPath] ?? '').split('\n').map(l => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '';
      description = fallbackDesc.slice(0, 200);
    }
    // A repository skill's id is derived from its slug, so one imported from another path is in the same read.
    const existing = importedByPath.get(dir) ?? importedById.get(projectSkillId('repository', repositoryId, slug));
    discovered.push({
      path: dir,
      slug,
      name,
      description,
      file_count: fileCount,
      total_bytes: totalBytes,
      imported_skill_id: existing ? String(existing.id) : null,
      imported_version: existing ? Number(existing.latest_version) : null,
    });
  }
  discovered.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { commit: cached.sha, updated_at: cached.updated_at, skills: discovered };
}

function normalizeRepoSkillDirPath(raw: unknown, field = 'path'): string {
  if (typeof raw !== 'string') fail(400, 'invalid_skill_path', field);
  let value = (raw as string).trim().replace(/\/+$/, '');
  if (!value) fail(400, 'invalid_skill_path', field);
  if (value.endsWith('/SKILL.md')) value = value.slice(0, -'/SKILL.md'.length);
  if (!value.startsWith('.agents/skills/')) value = `.agents/skills/${value}`;
  const rel = value.slice('.agents/skills/'.length);
  if (!safeSkillSubpath(rel)) fail(400, 'invalid_skill_path', field);
  return `.agents/skills/${rel}`;
}

export interface GitTreeItem {
  path: string;
  type: string;
  mode: string;
  sha: string;
  size?: number;
}

/**
 * Extracts and validates one or all `.agents/skills/<dir>/**` skill directories from a trusted Git tree.
 * Rejects symlinks (`120000`), git submodules (`160000`), path escapes, unknown binaries and size violations.
 */
export async function extractSkillsFromTrustedGitTree(
  tree: GitTreeItem[],
  readBlob: (item: GitTreeItem) => Promise<Buffer>,
  options: { targetPath?: string; all?: boolean } = {},
): Promise<{ path: string; defaultSlug: string; files: SkillFileInput[] }[]> {
  const underSkills = tree.filter(item => item.type !== 'tree' && skillTreePath(String(item.path ?? '')));

  const targetDir = options.targetPath ? normalizeRepoSkillDirPath(options.targetPath, 'path') : null;
  if (targetDir) {
    // Reject if the target path itself, an ancestor symlink/submodule, or anything inside it is unsafe.
    const conflicting = underSkills.filter(item =>
      item.path === targetDir
      || item.path.startsWith(targetDir + '/')
      || (targetDir.startsWith(item.path + '/') && (item.type !== 'blob' || !['100644', '100755'].includes(item.mode))));
    for (const item of conflicting) {
      if (item.type !== 'blob' || !['100644', '100755'].includes(item.mode)) {
        throw Object.assign(new HttpError(400, 'invalid_skill_file', 'path'), {
          detail: `${item.path} 不是普通文件（符号链接或子模块）。`,
        });
      }
      const sub = item.path.slice('.agents/skills/'.length);
      if (!safeSkillSubpath(sub)) {
        throw Object.assign(new HttpError(400, 'invalid_skill_file', 'path'), {
          detail: `${item.path} 不是合法的 .agents/skills/ 文件路径。`,
        });
      }
    }
    const entry = conflicting.find(item => item.path === `${targetDir}/SKILL.md`);
    if (!entry) fail(404, 'skill_source_not_found', 'path');

    // Exclude nested child skill subtrees (directories underneath targetDir that declare their own SKILL.md).
    const nestedSkillDirs = conflicting
      .filter(item => item.path !== `${targetDir}/SKILL.md` && item.path.endsWith('/SKILL.md'))
      .map(item => item.path.slice(0, -'/SKILL.md'.length));
    const owned = conflicting
      .filter(item => item.path.startsWith(targetDir + '/') && !nestedSkillDirs.some(child => item.path.startsWith(child + '/')))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
    if (owned.length > SKILL_MAX_FILES) {
      throw Object.assign(new HttpError(400, 'too_many_skill_files', 'path'), {
        detail: `${targetDir} 下共有 ${owned.length} 个文件，超过单 Skill 上限 ${SKILL_MAX_FILES} 个。`,
      });
    }
    let totalBytes = 0;
    const files: SkillFileInput[] = [];
    for (const item of owned) {
      if (typeof item.size === 'number' && item.size > SKILL_MAX_FILE_BYTES) {
        throw Object.assign(new HttpError(400, 'skill_file_too_large', item.path), {
          detail: `${item.path} 超过单文件 512 KiB 上限。`,
        });
      }
      const data = await readBlob(item);
      if (data.length > SKILL_MAX_FILE_BYTES) {
        throw Object.assign(new HttpError(400, 'skill_file_too_large', item.path), {
          detail: `${item.path} 超过单文件 512 KiB 上限。`,
        });
      }
      totalBytes += data.length;
      if (totalBytes > SKILL_MAX_TOTAL_BYTES) {
        throw Object.assign(new HttpError(400, 'skill_file_too_large', targetDir), {
          detail: `${targetDir} 总大小超过单 Skill 8 MiB 上限。`,
        });
      }
      const rel = item.path.slice(targetDir.length + 1);
      files.push(classifySkillBlob(rel, data, item.mode === '100755'));
    }
    return [{ path: targetDir, defaultSlug: deriveSkillSlug(targetDir), files }];
  }

  // Whole `.agents/skills/` import: validate all non-tree items under `.agents/skills/`.
  for (const item of underSkills) {
    if (item.type !== 'blob' || !['100644', '100755'].includes(item.mode)) {
      throw Object.assign(new HttpError(400, 'invalid_skill_file', item.path), {
        detail: `${item.path} 不是普通文件（符号链接或子模块）。`,
      });
    }
    if (item.path === '.agents/skills' || !safeSkillSubpath(item.path.slice('.agents/skills/'.length))) {
      throw Object.assign(new HttpError(400, 'invalid_skill_file', item.path), {
        detail: `${item.path} 不是合法的 .agents/skills/ 文件路径。`,
      });
    }
  }
  const roots = underSkills
    .filter(item => skillEntryPath(item.path))
    .map(item => item.path.slice(0, -'/SKILL.md'.length))
    .sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  if (!roots.length) fail(404, 'skill_source_not_found', 'path');

  const claimed = new Set<string>();
  const results: { path: string; defaultSlug: string; files: SkillFileInput[] }[] = [];
  for (const dir of roots) {
    const owned = underSkills
      .filter(item => !claimed.has(item.path) && item.path.startsWith(dir + '/'))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
    for (const item of owned) claimed.add(item.path);
    if (owned.length > SKILL_MAX_FILES) {
      throw Object.assign(new HttpError(400, 'too_many_skill_files', dir), {
        detail: `${dir} 下共有 ${owned.length} 个文件，超过单 Skill 上限 ${SKILL_MAX_FILES} 个。`,
      });
    }
    let totalBytes = 0;
    const files: SkillFileInput[] = [];
    for (const item of owned) {
      if (typeof item.size === 'number' && item.size > SKILL_MAX_FILE_BYTES) {
        throw Object.assign(new HttpError(400, 'skill_file_too_large', item.path), {
          detail: `${item.path} 超过单文件 512 KiB 上限。`,
        });
      }
      const data = await readBlob(item);
      if (data.length > SKILL_MAX_FILE_BYTES) {
        throw Object.assign(new HttpError(400, 'skill_file_too_large', item.path), {
          detail: `${item.path} 超过单文件 512 KiB 上限。`,
        });
      }
      totalBytes += data.length;
      if (totalBytes > SKILL_MAX_TOTAL_BYTES) {
        throw Object.assign(new HttpError(400, 'skill_file_too_large', dir), {
          detail: `${dir} 总大小超过单 Skill 8 MiB 上限。`,
        });
      }
      const rel = item.path.slice(dir.length + 1);
      files.push(classifySkillBlob(rel, data, item.mode === '100755'));
    }
    results.push({ path: dir, defaultSlug: deriveSkillSlug(dir), files });
  }
  results.sort((a, b) => (a.path < b.path ? -1 : 1));
  return results;
}

/**
 * Imports one or all `.agents/skills/<name>/**` directories from a repository's trusted base branch
 * (either from the verified `trustedCachedRuleFiles` snapshot or live from GitHub / `GitCache` mirror).
 */
export async function importRepositorySkills(
  store: Store,
  repositoryId: string,
  input: {
    path?: unknown;
    slug?: unknown;
    all?: unknown;
    commit?: unknown;
    source?: unknown;
  },
  actor: string,
  options: { githubUrl?: string; mirror?: Mirror; beforeCommit?: () => void | Promise<void> } = {},
): Promise<{
  commit: string;
  branch: string | null;
  source: 'cache' | 'live';
  imported: { skill: SkillSummary; version: SkillVersionDetail; created: boolean }[];
}> {
  const wantAll = input.all === true;
  if (input.all !== undefined && typeof input.all !== 'boolean') fail(400, 'invalid_skill_import', 'all');
  if (wantAll && input.path !== undefined) fail(400, 'invalid_skill_import', 'path');
  if (wantAll && input.slug !== undefined) fail(400, 'invalid_skill_import', 'slug');
  if (!wantAll && input.path === undefined) fail(400, 'invalid_skill_path', 'path');
  const explicitSlug = input.slug !== undefined ? (() => {
    if (typeof input.slug !== 'string' || !SKILL_SLUG_PATTERN.test(input.slug)) fail(400, 'invalid_skill_slug', 'slug');
    return input.slug as string;
  })() : undefined;
  const requestedCommit = input.commit !== undefined ? (() => {
    if (typeof input.commit !== 'string' || !/^[a-f0-9]{40}$/.test(input.commit)) fail(400, 'invalid_skill_import', 'commit');
    return input.commit as string;
  })() : undefined;
  const requestedSource = input.source !== undefined ? (() => {
    if (input.source !== 'cache' && input.source !== 'live') fail(400, 'invalid_skill_import', 'source');
    return input.source as 'cache' | 'live';
  })() : undefined;

  const repo = await readRepository(store, repositoryId);
  if (!repo) fail(404, 'repository_not_found');

  const cached = await trustedCachedRuleFiles(store, repositoryId);
  const useCache = requestedSource === 'cache' || (requestedSource === undefined && requestedCommit !== undefined && cached?.sha === requestedCommit);

  let commitSha: string;
  let branchName: string | null = null;
  let sourceUsed: 'cache' | 'live';
  let extracted: { path: string; defaultSlug: string; files: SkillFileInput[] }[];

  if (useCache) {
    if (!cached || (requestedCommit && cached.sha !== requestedCommit)) {
      fail(409, 'skill_source_commit_unavailable', 'commit');
    }
    commitSha = cached!.sha;
    sourceUsed = 'cache';
    const syntheticTree: GitTreeItem[] = Object.keys(cached!.files)
      .filter(p => skillTreePath(p))
      .map(path => ({ path, type: 'blob', mode: '100644', sha: path, size: Buffer.byteLength(String(cached!.files[path] ?? ''), 'utf8') }));
    extracted = await extractSkillsFromTrustedGitTree(
      syntheticTree,
      async item => Buffer.from(String(cached!.files[item.path] ?? ''), 'utf8'),
      wantAll ? { all: true } : { targetPath: String(input.path) },
    );
  } else {
    try {
      const policy = await readPolicy(store, repositoryId);
      const github = new GitHub(store, repo!, new Redactor(), async () => {}, options.githubUrl);
      await github.connect(false);
      const configuredBranch = String(policy?.base_branch || '').trim();
      let branch = configuredBranch || github.defaultBranch;
      let ref = await github.ref(branch);
      if (!ref && configuredBranch && configuredBranch !== github.defaultBranch) {
        branch = github.defaultBranch;
        ref = await github.ref(branch);
      }
      if (!ref) fail(409, 'repository_has_no_commit');
      commitSha = ref!.object.sha;
      branchName = branch;
      // Security invariant: never import from an arbitrary untrusted PR/unmerged commit SHA.
      if (requestedCommit && requestedCommit !== commitSha) {
        fail(409, 'skill_source_commit_unavailable', 'commit');
      }
      sourceUsed = 'live';
      const listing = options.mirror?.has(commitSha) ? await options.mirror.listing(commitSha) : null;
      const tree = (listing ?? await repositoryTree(github, (await github.request('GET', github.path('/git/commits/' + commitSha))).tree.sha)).tree as GitTreeItem[];
      const readBlob = async (item: GitTreeItem): Promise<Buffer> => {
        if (listing && options.mirror) {
          const fromMirror = await options.mirror.blob(item.sha);
          if (fromMirror) return fromMirror;
        }
        const blob = await github.request('GET', github.path('/git/blobs/' + item.sha));
        return Buffer.from(String(blob.content ?? ''), 'base64');
      };
      extracted = await extractSkillsFromTrustedGitTree(
        tree,
        readBlob,
        wantAll ? { all: true } : { targetPath: String(input.path) },
      );
    } catch (error) {
      if (error instanceof TaskError) {
        const status = error.state === 'waiting_permission' ? 403 : error.state === 'waiting_configuration' ? 409 : 503;
        throw Object.assign(new HttpError(status, error.code), error.detail ? { detail: error.detail } : {});
      }
      throw error;
    }
  }

  // Validate all extracted skills before committing any row so multi-skill import is atomic.
  const usedSlugs = new Set<string>();
  const prepared = extracted.map(entry => {
    let slug = explicitSlug ?? entry.defaultSlug;
    if (!explicitSlug && usedSlugs.has(slug)) {
      slug = `${slug.slice(0, 56)}-${sha256Text(entry.path).slice(0, 7)}`;
    }
    if (usedSlugs.has(slug)) fail(400, 'duplicate_skill_slug', 'slug');
    usedSlugs.add(slug);
    const validated = validateSkillFiles(entry.files, { field: entry.path });
    return {
      id: projectSkillId('repository', repositoryId, slug),
      slug,
      sourcePath: entry.path,
      validated,
    };
  });

  const imported = await store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    await options.beforeCommit?.();
    const result = [];
    for (const item of prepared) {
      const { newSkill: _newSkill, ...res } = await upsertSkillVersion(store, {
        id: item.id,
        scope_kind: 'project',
        repository_id: repositoryId,
        slug: item.slug,
        origin: 'repository',
        source_path: item.sourcePath,
        source_meta: {
          commit: commitSha,
          ...(branchName ? { branch: branchName } : {}),
          path: item.sourcePath,
          source: sourceUsed,
        },
        validated: item.validated,
        actor,
      });
      if (res.created) {
        store.audit(actor, 'skill.imported', `${item.id}@${res.version.version}`, repositoryId);
      }
      result.push(res);
    }
    return result;
  });

  return { commit: commitSha, branch: branchName, source: sourceUsed, imported };
}

/**
 * Resolves a library-backed skill bundle's items (`[{ skill_id, version }]`) for `repositoryId`,
 * enforcing scope isolation, deduplicating identical `(skill_id, version)` entries, and rejecting
 * conflicting versions or origins for the same skill slug with `400 skill_version_conflict`.
 */
export function resolveLibraryBundleItems(
  store: Store,
  repositoryId: string,
  rawItems: unknown,
  field: string,
  options: { allowEmpty?: boolean; allowReadFields?: boolean; readVersion: (skillId: string, version: number) => ResolvedSkillVersion },
): {
  items: { skill_id: string; version: number; slug: string; origin: SkillOrigin; content_hash: string }[];
  files: { path: string; content: string; encoding?: SkillFileEncoding; executable?: boolean }[];
} {
  if (!Array.isArray(rawItems) || (!options.allowEmpty && !rawItems.length) || rawItems.length > LIBRARY_BUNDLE_MAX_ITEMS) {
    return fail(400, 'invalid_skill_source', field);
  }
  if (rawItems.length === 0) return { items: [], files: [] };
  const allowedEntryKeys = options.allowReadFields
    ? ['skill_id', 'version', 'slug', 'origin', 'content_hash']
    : ['skill_id', 'version'];
  const seenExact = new Set<string>();
  const bySlug = new Map<string, { skill_id: string; version: number; origin: SkillOrigin; field: string }>();
  const items: { skill_id: string; version: number; slug: string; origin: SkillOrigin; content_hash: string }[] = [];
  const files: { path: string; content: string; encoding?: SkillFileEncoding; executable?: boolean }[] = [];
  let totalFiles = 0;
  let totalBytes = 0;

  for (let i = 0; i < rawItems.length; i++) {
    const rawEntry = rawItems[i];
    const itemField = `${field}[${i}]`;
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return fail(400, 'invalid_skill_source', itemField);
    const entry = rawEntry as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (!allowedEntryKeys.includes(key)) fail(400, 'unknown_field', `${itemField}.${key}`);
    }
    if (typeof entry.skill_id !== 'string' || !SKILL_ID_PATTERN.test(entry.skill_id)) {
      return fail(400, 'invalid_skill_id', `${itemField}.skill_id`);
    }
    if (!Number.isSafeInteger(entry.version) || Number(entry.version) < 1) {
      return fail(400, 'invalid_skill_version', `${itemField}.version`);
    }
    const skillId: string = entry.skill_id;
    const versionNum = Number(entry.version);
    const exactKey = `${skillId}@${versionNum}`;
    if (seenExact.has(exactKey)) continue;

    let resolved: { skill: SkillSummary; version: SkillVersionDetail };
    try {
      resolved = options.readVersion(skillId, versionNum);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        fail(400, error.code, `${itemField}.${error.code === 'skill_version_not_found' ? 'version' : 'skill_id'}`);
      }
      throw error;
    }

    const prior = bySlug.get(resolved.skill.slug);
    if (prior && (prior.skill_id !== skillId || prior.version !== versionNum)) {
      fail(400, 'skill_version_conflict', itemField, {
        slug: resolved.skill.slug,
        existing: { skill_id: prior.skill_id, version: prior.version, origin: prior.origin },
        conflicting: { skill_id: skillId, version: versionNum, origin: resolved.skill.origin },
      });
    }
    totalFiles += resolved.version.file_count;
    if (totalFiles > LIBRARY_BUNDLE_MAX_FILES) {
      throw Object.assign(new HttpError(400, 'too_many_skill_files', field), {
        detail: `单个角色或技能包最多包含 ${LIBRARY_BUNDLE_MAX_FILES} 个文件。`,
      });
    }
    totalBytes += resolved.version.total_bytes;
    if (totalBytes > LIBRARY_BUNDLE_MAX_BYTES) {
      throw Object.assign(new HttpError(400, 'skill_file_too_large', field), {
        detail: `单个角色或技能包总大小超过 16 MiB 上限。`,
      });
    }
    seenExact.add(exactKey);
    bySlug.set(resolved.skill.slug, { skill_id: skillId, version: versionNum, origin: resolved.skill.origin, field: itemField });
    items.push({
      skill_id: skillId,
      version: versionNum,
      slug: resolved.skill.slug,
      origin: resolved.skill.origin,
      content_hash: resolved.version.content_hash,
    });
    for (const file of resolved.version.files) {
      files.push({
        path: `${resolved.skill.slug}/${file.path}`,
        content: file.content,
        ...(file.encoding === 'base64' ? { encoding: 'base64' as const } : {}),
        ...(file.executable ? { executable: true } : {}),
      });
    }
  }
  return { items, files };
}

// ---------------------------------------------------------------------------
// Strictly owner-isolated Personal Skill Library (`scope_kind = 'personal'`).
// Only `owner_principal_id === principalId` can ever read, mutate, or mount.
// ---------------------------------------------------------------------------

function resolvePersonalSkillId(principalId: string, slugOrId: string): { id: string; slug: string } {
  if (typeof slugOrId !== 'string' || !slugOrId.trim()) fail(400, 'invalid_skill_slug', 'slug');
  const raw = slugOrId.trim();
  if (raw.startsWith('personal:')) {
    const parsed = parseSkillId(raw);
    if (!parsed || parsed.scope_kind !== 'personal' || parsed.owner_principal_id !== principalId) {
      // Never disclose existence of another principal's personal skill.
      return fail(404, 'skill_not_found');
    }
    return { id: raw, slug: parsed.slug };
  }
  if (!SKILL_SLUG_PATTERN.test(raw)) fail(400, 'invalid_skill_slug', 'slug');
  return { id: personalSkillId(principalId, raw), slug: raw };
}

async function readOwnedPersonalSkill(store: Store, principalId: string, slugOrId: string): Promise<Row | undefined> {
  const { id } = resolvePersonalSkillId(principalId, slugOrId);
  const [row] = await store.pg.sql`
    SELECT * FROM skills
    WHERE id = ${id} AND scope_kind = 'personal' AND owner_principal_id = ${principalId}
  `;
  return row ? oldRow(row) : undefined;
}

export async function listPersonalSkills(
  store: Store,
  principalId: string,
  options: { query?: string; offset?: number; limit?: number } = {},
): Promise<{ skills: SkillSummary[]; total: number; next_offset: number | null }> {
  const sql = store.pg.sql;
  const q = options.query?.trim().toLowerCase();
  const pattern = q ? `%${q.replace(/[%_\\]/g, ch => '\\' + ch)}%` : null;
  const where = sql`s.scope_kind = 'personal' AND s.owner_principal_id = ${principalId}
    ${pattern ? sql`AND (lower(s.slug) LIKE ${pattern} ESCAPE '\\' OR lower(s.name) LIKE ${pattern} ESCAPE '\\' OR lower(s.description) LIKE ${pattern} ESCAPE '\\')` : sql``}`;
  const [count] = await sql`SELECT count(*)::int AS n FROM skills s WHERE ${where}`;
  const total = Number(count?.n ?? 0);
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const rows = await sql`
    SELECT s.*, v.content_hash AS v_content_hash, v.file_count AS v_file_count, v.total_bytes AS v_total_bytes, v.source_meta AS v_source_meta
    FROM skills s
    LEFT JOIN skill_versions v ON v.skill_id = s.id AND v.version = s.latest_version
    WHERE ${where}
    ORDER BY s.updated_at DESC, s.slug COLLATE "C"
    LIMIT ${limit} OFFSET ${offset}
  `;
  const skills = rows.map(item => oldRow(item)).map(row => toSkillSummary(row, {
    content_hash: row.v_content_hash,
    file_count: row.v_file_count,
    total_bytes: row.v_total_bytes,
    source_meta: row.v_source_meta,
  }));
  return { skills, total, next_offset: offset + skills.length < total ? offset + skills.length : null };
}

export async function getPersonalSkill(
  store: Store,
  principalId: string,
  slugOrId: string,
  options: { version?: number; include_content?: boolean } = {},
): Promise<{ skill: SkillSummary; version: SkillVersionDetail | SkillVersionSummary; versions: SkillVersionSummary[] }> {
  const row = await readOwnedPersonalSkill(store, principalId, slugOrId);
  if (!row) fail(404, 'skill_not_found');
  const skillId = String(row!.id);
  const latestNum = Number(row!.latest_version);
  const targetVersion = options.version ?? latestNum;
  if (!Number.isSafeInteger(targetVersion) || targetVersion < 1) fail(400, 'invalid_skill_version', 'version');
  const sql = store.pg.sql;
  const [picked, history] = await Promise.all([
    sql`SELECT * FROM skill_versions WHERE skill_id = ${skillId} AND version IN (${latestNum}, ${targetVersion})`,
    sql`SELECT * FROM skill_versions WHERE skill_id = ${skillId} ORDER BY version DESC LIMIT 50`,
  ]);
  const rows = picked.map(item => oldRow(item));
  const latestRow = rows.find(item => Number(item.version) === latestNum);
  const targetRow = rows.find(item => Number(item.version) === targetVersion);
  if (!targetRow) fail(404, 'skill_version_not_found');
  return {
    skill: toSkillSummary(row!, latestRow),
    version: options.include_content === false ? toVersionSummary(targetRow!) : toVersionDetail(targetRow!),
    versions: history.map(item => toVersionSummary(oldRow(item))),
  };
}

export async function listPersonalSkillVersions(
  store: Store,
  principalId: string,
  slugOrId: string,
  options: { offset?: number; limit?: number } = {},
): Promise<{ skill_id: string; versions: SkillVersionSummary[]; total: number; next_offset: number | null }> {
  const row = await readOwnedPersonalSkill(store, principalId, slugOrId);
  if (!row) fail(404, 'skill_not_found');
  const skillId = String(row!.id);
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const sql = store.pg.sql;
  const [count] = await sql`SELECT count(*)::int AS n FROM skill_versions WHERE skill_id = ${skillId}`;
  const total = Number(count?.n ?? 0);
  const rows = await sql`SELECT * FROM skill_versions WHERE skill_id = ${skillId} ORDER BY version DESC LIMIT ${limit} OFFSET ${offset}`;
  return {
    skill_id: skillId,
    versions: rows.map(item => toVersionSummary(oldRow(item))),
    total,
    next_offset: offset + rows.length < total ? offset + rows.length : null,
  };
}

export async function createPersonalSkill(
  store: Store,
  principalId: string,
  input: { slug: unknown; files: unknown },
  actor: string,
): Promise<{ skill: SkillSummary; version: SkillVersionDetail; created: boolean }> {
  if (typeof input.slug !== 'string' || !SKILL_SLUG_PATTERN.test(input.slug)) {
    fail(400, 'invalid_skill_slug', 'slug');
  }
  const slug = input.slug as string;
  const id = personalSkillId(principalId, slug);
  const redactor = configuredRedactor(store);
  const validated = validateSkillFiles(input.files, { redact: value => redactor.text(value), field: 'files' });
  const { newSkill: _newSkill, ...result } = await upsertSkillVersion(store, {
    id,
    scope_kind: 'personal',
    repository_id: null,
    owner_principal_id: principalId,
    slug,
    origin: 'personal',
    source_path: null,
    source_meta: { origin: 'personal' },
    validated,
    actor,
    createOnly: true,
  });
  store.audit(actor, 'personal_skill.created', `${id}@${result.version.version}`);
  return result;
}

export async function updatePersonalSkill(
  store: Store,
  principalId: string,
  slugOrId: string,
  input: { expected_version: unknown; files: unknown },
  actor: string,
): Promise<{ skill: SkillSummary; version: SkillVersionDetail; created: boolean }> {
  const row = await readOwnedPersonalSkill(store, principalId, slugOrId);
  if (!row) fail(404, 'skill_not_found');
  if (!Number.isSafeInteger(input.expected_version) || Number(input.expected_version) < 1) {
    fail(400, 'expected_version_required', 'expected_version');
  }
  const redactor = configuredRedactor(store);
  const validated = validateSkillFiles(input.files, { redact: value => redactor.text(value), field: 'files' });
  const skillId = String(row!.id);
  const { newSkill: _newSkill, ...result } = await upsertSkillVersion(store, {
    id: skillId,
    scope_kind: 'personal',
    repository_id: null,
    owner_principal_id: principalId,
    slug: String(row!.slug),
    origin: 'personal',
    source_path: null,
    source_meta: { origin: 'personal' },
    validated,
    actor,
    expectedVersion: Number(input.expected_version),
  });
  if (result.created) {
    store.audit(actor, 'personal_skill.updated', `${skillId}@${result.version.version}`);
  }
  return result;
}

export async function deletePersonalSkill(
  store: Store,
  principalId: string,
  slugOrId: string,
  expectedVersion: unknown,
  actor: string,
): Promise<{ deleted: true; id: string }> {
  const row = await readOwnedPersonalSkill(store, principalId, slugOrId);
  if (!row) fail(404, 'skill_not_found');
  if (!Number.isSafeInteger(expectedVersion) || Number(expectedVersion) < 1) {
    fail(400, 'expected_version_required', 'expected_version');
  }
  const skillId = String(row!.id);
  const slug = String(row!.slug);
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'personal-skill:' + principalId + ':' + slug}, 0))`;
    const [current] = await sql`
      SELECT latest_version FROM skills
      WHERE id = ${skillId} AND scope_kind = 'personal' AND owner_principal_id = ${principalId}
      FOR UPDATE
    `;
    if (!current) return fail(404, 'skill_not_found');
    if (Number(current.latest_version) !== Number(expectedVersion)) {
      return fail(409, 'skill_revision_conflict', 'expected_version', { current_version: Number(current.latest_version) });
    }
    const delegates = await sql`
      SELECT id, skill_ids FROM personal_delegates WHERE owner_principal_id = ${principalId}
    `;
    if (delegates.some(d => Array.isArray(d.skill_ids) && (d.skill_ids as unknown[]).some(s => String(s) === skillId || String(s) === slug))) {
      return fail(409, 'skill_in_use', 'id');
    }
    await sql`DELETE FROM skill_versions WHERE skill_id = ${skillId}`;
    await sql`DELETE FROM skills WHERE id = ${skillId} AND owner_principal_id = ${principalId}`;
    store.audit(actor, 'personal_skill.deleted', skillId);
    return { deleted: true as const, id: skillId };
  });
}

/**
 * Loads latest immutable versions of personal skills strictly owned by `principalId` for isolated container mounting.
 * Never loads another user's skills, project skills, or repository checkout skills.
 */
export async function readPersonalSkillBundle(
  store: Store,
  principalId: string,
  skillRefs: readonly string[],
): Promise<{ versions: { skill_id: string; slug: string; version: number; content_hash: string }[]; files: SkillStoreFile[] }> {
  const versions: { skill_id: string; slug: string; version: number; content_hash: string }[] = [];
  const files: SkillStoreFile[] = [];
  const seen = new Set<string>();
  let totalFiles = 0;
  let totalBytes = 0;
  for (const rawRef of skillRefs) {
    const { id } = resolvePersonalSkillId(principalId, rawRef);
    if (seen.has(id)) continue;
    seen.add(id);
    const detail = await getPersonalSkill(store, principalId, id, { include_content: true });
    const ver = detail.version as SkillVersionDetail;
    totalFiles += ver.file_count;
    totalBytes += ver.total_bytes;
    if (totalFiles > LIBRARY_BUNDLE_MAX_FILES) {
      fail(400, 'too_many_skill_files', 'skill_ids');
    }
    if (totalBytes > LIBRARY_BUNDLE_MAX_BYTES) {
      fail(400, 'skill_file_too_large', 'skill_ids');
    }
    versions.push({ skill_id: detail.skill.id, slug: detail.skill.slug, version: ver.version, content_hash: ver.content_hash });
    files.push(...toSkillStoreFiles(detail.skill.slug, ver.files));
  }
  return { versions, files };
}
