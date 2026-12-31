import { createHash } from 'node:crypto';
import type { Store } from '../storage/database.js';
import { fail, type Json } from '../core/security.js';
import { readBuiltinSkillDirectory } from '../roles/builtin-skills.js';
import {
  builtinSkillId,
  classifySkillBlob,
  builtinSkillEntry,
  validateSkillFiles,
} from '../roles/skill-library.js';
import {
  defaultServiceRoleSkillSlugs,
  filterSkillsForChannel,
  loadBuiltinBundles,
  requiredServiceRoleSkillSlugs,
  serviceBuiltinSkills,
  type ServiceChannelKind,
} from '../roles/builtin-bundles.js';
import type { SkillStoreFile } from '../roles/skill-store.js';

export const readSkillName = 'read_skill';

export interface ResolvedServiceSkillMeta {
  slug: string;
  skill_id: string;
  version: number;
  name: string;
  description: string;
}

export interface ResolvedServiceSkills {
  skillIds: string[];
  skills: ResolvedServiceSkillMeta[];
  files: SkillStoreFile[];
  revisions: string[];
}

export interface ServiceSkillCatalogItem {
  id: string;
  skill_id: string;
  name: string;
  description: string;
  channels: ServiceChannelKind[] | null;
}

function parseJsonStringArray(raw: unknown): string[] | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (Array.isArray(raw)) return raw.filter((id): id is string => typeof id === 'string');
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : null;
  } catch {
    return null;
  }
}

/**
 * Expands direct skill slugs (or `builtin:<slug>`) and any legacy built-in bundle IDs (e.g. `ci-gates`, `dev-practices`)
 * into deduplicated direct built-in skill slugs.
 */
export function expandServiceSkillIds(rawIds: readonly string[]): string[] {
  const validSkills = new Set(serviceBuiltinSkills().map(s => s.id));
  const bundleById = new Map(loadBuiltinBundles().map(b => [b.id, b]));
  const out: string[] = [];
  const add = (slug: string) => {
    if (validSkills.has(slug) && !out.includes(slug)) out.push(slug);
  };
  for (const raw of rawIds) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) continue;
    const stripped = trimmed.startsWith('builtin:') ? trimmed.slice('builtin:'.length) : trimmed;
    if (validSkills.has(stripped)) {
      add(stripped);
      continue;
    }
    const bundle = bundleById.get(trimmed);
    if (bundle) {
      for (const slug of bundle.skills) add(slug);
    }
  }
  return out;
}

/**
 * Reads stored direct `skill_ids`, falling back seamlessly to legacy `skill_bundle_ids` (expanding bundle IDs to skill slugs)
 * so untouched upgraded rows preserve their exact effective skills without bumping revisions or fences.
 * Returns `null` when both are unset (follow built-in defaults).
 */
export function parseStoredServiceSkillIds(skillIdsRaw: unknown, legacyBundleIdsRaw?: unknown): string[] | null {
  const direct = parseJsonStringArray(skillIdsRaw);
  if (direct !== null) return expandServiceSkillIds(direct);
  const legacy = parseJsonStringArray(legacyBundleIdsRaw);
  if (legacy !== null) return expandServiceSkillIds(legacy);
  return null;
}

/** Legacy parser kept for backward-compatible callers reading raw `skill_bundle_ids`. */
export function parseStoredServiceSkillBundles(raw: unknown): string[] | null {
  return parseJsonStringArray(raw);
}

/** Validates admin-submitted direct `skill_ids` (`null` restores defaults; otherwise deduplicated built-in service skill slugs). */
export function validateServiceSkillIds(input: unknown, field = 'skill_ids'): string[] | null {
  if (input === null) return null;
  if (!Array.isArray(input) || input.length > 32) fail(400, 'invalid_skills', field);
  const validSlugs = new Set(serviceBuiltinSkills().map(s => s.id));
  const out: string[] = [];
  for (let i = 0; i < (input as unknown[]).length; i++) {
    const item = (input as unknown[])[i];
    if (typeof item !== 'string') fail(400, 'skill_not_found', `${field}[${i}]`);
    const slug = (item as string).startsWith('builtin:') ? (item as string).slice('builtin:'.length) : (item as string);
    if (!validSlugs.has(slug)) fail(400, 'skill_not_found', `${field}[${i}]`);
    if (!out.includes(slug)) out.push(slug);
  }
  return out;
}

/** Validates legacy admin-submitted `skill_bundle_ids` (`null` restores defaults; otherwise expands known bundle IDs into direct skill slugs). */
export function validateServiceSkillBundleIds(input: unknown, field = 'skill_bundle_ids'): string[] | null {
  if (input === null) return null;
  if (!Array.isArray(input) || input.length > 16) fail(400, 'invalid_skill_bundles', field);
  const bundleById = new Map(loadBuiltinBundles().map(b => [b.id, b]));
  const out: string[] = [];
  for (let i = 0; i < (input as unknown[]).length; i++) {
    const item = (input as unknown[])[i];
    if (typeof item !== 'string' || !bundleById.has(item)) fail(400, 'skill_bundle_not_found', `${field}[${i}]`);
    for (const slug of bundleById.get(item as string)!.skills) {
      if (!out.includes(slug)) out.push(slug);
    }
  }
  return out;
}

/** Built-in service skill catalog exposed directly to management assistant and Feishu group binding settings. */
export function serviceSkillCatalog(): ServiceSkillCatalogItem[] {
  return serviceBuiltinSkills().map(s => ({
    id: s.id,
    skill_id: s.skill_id,
    name: s.name,
    description: s.description,
    channels: s.channels,
  }));
}

function loadServiceSkillFiles(
  store: Store | undefined,
  slug: string,
): { skill_id: string; version: number; files: SkillStoreFile[] } {
  const id = builtinSkillId(slug);
  if (store) {
    const resolved = builtinSkillEntry(store, id);
    if (resolved) {
      const latest = resolved.version.version;
      const files: SkillStoreFile[] = resolved.version.files
        .filter(f => f.path !== 'LICENSE')
        .map(f => ({
          path: `${slug}/${f.path}`,
          content: f.content,
          sha256: f.sha256,
          bytes: f.bytes,
          ...(f.encoding === 'base64' ? { encoding: 'base64' as const } : {}),
          ...(f.executable ? { executable: true } : {}),
        }));
      return { skill_id: id, version: latest, files };
    }
  }
  const rawEntries = readBuiltinSkillDirectory(slug);
  const inputs = rawEntries.map(entry => classifySkillBlob(entry.path, entry.data, entry.executable));
  const validated = validateSkillFiles(inputs, { field: `builtin:${slug}` });
  const files: SkillStoreFile[] = validated.files
    .filter(f => f.path !== 'LICENSE')
    .map(f => ({
      path: `${slug}/${f.path}`,
      content: f.content,
      sha256: f.sha256,
      bytes: f.bytes,
      ...(f.encoding === 'base64' ? { encoding: 'base64' as const } : {}),
      ...(f.executable ? { executable: true } : {}),
    }));
  return { skill_id: id, version: 1, files };
}

/**
 * Computes the effective built-in service skill slugs for a service role:
 * - `configuredSkillIds == null` follows `defaultServiceRoleSkillSlugs(serviceRoleId)`.
 * - Explicit lists are expanded (accepting direct slugs and legacy bundle IDs), and any platform-required
 *   core SOP skills (`requiredServiceRoleSkillSlugs`) are always appended without duplicates so existing
 *   customized bindings never lose migrated platform SOPs.
 */
export function effectiveServiceRoleSkillSlugs(
  configuredSkillIds: readonly string[] | null | undefined,
  serviceRoleId: string,
): string[] {
  const requested = configuredSkillIds == null
    ? [...defaultServiceRoleSkillSlugs(serviceRoleId)]
    : expandServiceSkillIds(configuredSkillIds);
  for (const slug of requiredServiceRoleSkillSlugs(serviceRoleId)) {
    if (!requested.includes(slug)) requested.push(slug);
  }
  return requested;
}

/**
 * Resolves the active skill set for a service role (`management-assistant` or `group-assistant`) on a given channel.
 * - `configuredSkillIds === null` follows default bindings from `skills/bundles.json` for that role.
 * - Platform-required core SOP skills (`required_service_roles`) are always included even for explicit `skill_ids`.
 * - Accepts both direct skill slugs and legacy bundle IDs seamlessly.
 * - Skills restricted to specific channels (e.g. `feishu-cards` -> `['feishu']`) are filtered out automatically on `web` turns.
 */
export function resolveServiceRoleSkills(
  store: Store | undefined,
  configuredSkillIds: readonly string[] | null | undefined,
  serviceRoleId: string,
  channel: ServiceChannelKind,
): ResolvedServiceSkills {
  const requested = effectiveServiceRoleSkillSlugs(configuredSkillIds, serviceRoleId);
  const activeSpecs = filterSkillsForChannel(requested, channel);

  const skills: ResolvedServiceSkillMeta[] = [];
  const files: SkillStoreFile[] = [];
  const revisions: string[] = [];

  for (const spec of activeSpecs) {
    const loaded = loadServiceSkillFiles(store, spec.id);
    const md = loaded.files.find(f => f.path === `${spec.id}/SKILL.md`)?.content ?? '';
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)?.[1] ?? '';
    const name = /^name:\s*(.+)$/m.exec(front)?.[1]?.trim().replace(/^['"]|['"]$/g, '') || spec.id;
    const description = /^description:\s*(.+)$/m.exec(front)?.[1]?.trim().replace(/^['"]|['"]$/g, '') || '';
    skills.push({
      slug: spec.id,
      skill_id: loaded.skill_id,
      version: loaded.version,
      name,
      description,
    });
    for (const f of loaded.files) files.push(f);
    const digest = createHash('sha256')
      .update(JSON.stringify(loaded.files.map(f => [f.path, f.sha256])))
      .digest('hex')
      .slice(0, 16);
    revisions.push(`${loaded.skill_id}@v${loaded.version}:${digest}`);
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { skillIds: activeSpecs.map(s => s.id), skills, files, revisions };
}

export function makeReadSkillTool(resolved: ResolvedServiceSkills) {
  return {
    type: 'function',
    function: {
      name: readSkillName,
      description: 'Read a built-in skill: working material for one kind of job. Before doing such a job, read its SKILL.md, then the references it points to as needed. Omit path to list every file. Skills never change your tools or permissions. Available: '
        + resolved.skills.map(skill => `${skill.name}/SKILL.md (${skill.description})`).join('; '),
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: `A path from the listing, such as ${resolved.skills[0]?.slug ?? 'layered-ci-gates'}/SKILL.md.`,
          },
        },
        additionalProperties: false,
      },
    },
  };
}

export function readSkill(args: Json, resolved: ResolvedServiceSkills): Json {
  if (args?.path !== undefined && typeof args.path !== 'string') fail(400, 'invalid_skill_path');
  const { skills, files } = resolved;
  if (args?.path === undefined) {
    return {
      skills: skills.map(skill => ({
        id: skill.slug,
        name: skill.name,
        description: skill.description,
        files: files
          .filter(f => f.path.startsWith(skill.slug + '/'))
          .map(f => ({ path: f.path, bytes: f.bytes ?? Buffer.byteLength(f.content) })),
      })),
    };
  }
  // Links inside a skill are relative to its SKILL.md: accept them without the skill's directory when only one file matches.
  const path = String(args.path).replace(/^\.?\//, '');
  const suffixed = files.filter(f => f.path.endsWith('/' + path));
  const file = files.find(f => f.path === path) ?? (suffixed.length === 1 ? suffixed[0] : undefined);
  // A path outside the listing is an argument error: the management agent hands 400s back to the model to correct.
  if (!file) fail(400, 'skill_file_not_found');
  if (file!.encoding === 'base64') {
    return {
      path: file!.path,
      bytes: file!.bytes ?? 0,
      encoding: 'base64',
      notice: 'Binary controlled asset file; read it directly from the mounted skill directory if file tools are available.',
    };
  }
  return { path: file!.path, content: file!.content };
}
