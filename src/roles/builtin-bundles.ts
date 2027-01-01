import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Store } from '../storage/database.js';
import { builtinSkillsRootPath, readBuiltinSkillDirectory } from './builtin-skills.js';
import {
  builtinSkillId,
  classifySkillBlob,
  builtinSkillEntries,
  builtinSkillEntry,
  SKILL_SLUG_PATTERN,
  validateSkillFiles,
  type SkillFileEncoding,
  type SkillOrigin,
} from './skill-library.js';

export type ServiceChannelKind = 'web' | 'feishu';

export interface BuiltinBundleSpec {
  id: string;
  name: string;
  description: string;
  skills: string[];
  default_roles: string[];
  service_roles: string[];
  required_service_roles?: string[];
  channels?: ServiceChannelKind[];
}

export interface BuiltinBundleUpgradeItem {
  skill_id: string;
  slug: string;
  name: string;
  pinned_version: number;
  latest_version: number;
}

export interface BuiltinBundleUpgradeNotice {
  bundle_id: string;
  upgrades: BuiltinBundleUpgradeItem[];
}

export interface BuiltinSkillPreset {
  id: string;
  name: string;
  description: string;
  skills: string[];
  skill_ids: string[];
  default_roles: string[];
}

export interface BuiltinSkillUpgradeNotice {
  skill_id: string;
  slug: string;
  name: string;
  pinned_version: number;
  latest_version: number;
  role_ids: string[];
  role_versions: Record<string, number>;
}

export interface ServiceBuiltinSkillSpec {
  id: string;
  skill_id: string;
  name: string;
  description: string;
  channels: ServiceChannelKind[] | null;
  default_service_roles: string[];
}

export interface ResolvedBuiltinSkillRef {
  skill_id: string;
  version: number;
  slug: string;
  origin: 'builtin';
  content_hash: string;
}

const BUILTIN_SKILL_LABELS: Record<string, { name: string; description: string }> = {
  'roadmap-decomposition': {
    name: '规划与路线图拆分',
    description: '面向复杂需求与大任务的渐进式路线图拆分与编排方法。',
  },
  'layered-ci-gates': {
    name: 'CI 门禁规范',
    description: '分层设计、评审与修复 GitHub Actions 流水线及仓库质量门禁。',
  },
  'test-driven-development': {
    name: '测试驱动开发（TDD）',
    description: '先编写可观测失败测试，再最小化实现并通过验证的开发工作流。',
  },
  'systematic-debugging': {
    name: '系统化根因排障',
    description: '先稳定复现与隔离根因，再实施修复并验证回归的排障方法。',
  },
  'feishu-cards': {
    name: '飞书互动卡片',
    description: '飞书 Card JSON 2.0 布局、VChart 图表与交互卡片规范（仅飞书渠道生效）。',
  },
  'launchpad-tools': {
    name: '平台统一工具手册',
    description: '面向群聊助手与管理助手的 platform_call 统一平台能力入口（list / describe / call）与各领域按需操作参考。',
  },
  'public-board-customization': {
    name: '公开看板定制',
    description: '配置项目公开看板基础参数、维护项目级独立看板脚本与自定义静态站标签、占位登记密钥并经试跑验证后发布。',
  },
  'public-board-design': {
    name: '好看板设计与响应式布局',
    description: '面向自定义公开看板标签（public_board_extensions）的 5 条内容信息设计原则、零假数据规范、原生 AI 刷新配置、data-board-block 响应式 HTML/CSS 范式及 390/768/1024/1440px 多端布局规范。',
  },
  'project-cognition': {
    name: '项目活认知',
    description: '在 LaunchPad 项目知识库（独立于代码仓）维护动态单源项目定位、能力级功能地图（confirmed/unverified）与取舍账本，仓内已有文档写 ref: 引用、缺失时写 managed: 并在补齐后自动退让清旧。',
  },
  'issue-feature-review': {
    name: '特性与体验类 Issue 检视',
    description: '面向特性/体验改进/新配置类 Issue 的用户视角 5 步思考链（定位与历史、需求来源、功能地图复用、用户场景与好用标准、认知税审查），先做功课给判断、不甩空白问卷。',
  },
  'issue-bug-triage': {
    name: '缺陷与回归类 Issue 排查',
    description: '面向 Bug/故障/回归类 Issue 的高效技术分诊：核对功能地图预期行为、复现隔离、path:line 根因链与最小修复和回归测试方案，零产品盘问打扰。',
  },
  'scenario-acceptance-and-refactor': {
    name: '场景验收与重构守卫',
    description: '覆盖重构/技术债 Issue 的不变量、兼容性与清旧范围核查，以及特性开发、测试与 PR 检视的用户场景走查、5 秒首屏自明（认知税）与活认知清旧同步。',
  },
  'automation-rules': {
    name: '项目自动化规则与定时兜底',
    description: '面向服务助手的项目统一自动化规则（24 类事件）、0-LLM 离线规则建议采纳、脚本自愈/回滚、必选中文权限清单展示、Actions Schedule Guard 及定时工作流并发规范。',
  },
  'feishu-schedules-and-events': {
    name: '飞书定时与事件订阅',
    description: '面向飞书群聊助手的会话定时任务（run_at / Cron / 间隔与合并定时）、33 类统一飞书事件订阅、QuickJS 过滤脚本与 Schema 7 天试跑规范（仅飞书渠道生效）。',
  },
  'feishu-github-and-media': {
    name: '飞书媒体与 GitHub 写入交付',
    description: '面向飞书群聊助手的媒体附件查看/压缩/回传、GitHub 平台托管媒体上传、Bot 自建 Issue/PR 正文维护、指派与合入细则及多相关小 Issue 内聚合批规范（仅飞书渠道生效）。',
  },
};

export interface ResolvedBuiltinBundle {
  id: string;
  name: string;
  origin: 'builtin';
  revision: number;
  content_hash: string;
  source: {
    type: 'library';
    origin: 'builtin';
    builtin_id: string;
    items: { skill_id: string; version: number; slug: string; origin: SkillOrigin; content_hash: string }[];
  };
  files: { path: string; sha256: string; bytes: number }[];
  fullFiles: { path: string; sha256: string; bytes: number; content: string; encoding?: SkillFileEncoding; executable?: boolean }[];
}

const BUNDLE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const ALLOWED_CHANNELS = new Set<ServiceChannelKind>(['web', 'feishu']);
const DEFAULT_MANIFEST_PATH = fileURLToPath(new URL('../../skills/bundles.json', import.meta.url));
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

let cachedDefaultBundles: BuiltinBundleSpec[] | null = null;
let cachedDefaultFileSnapshot: Map<string, ResolvedBuiltinBundle> | null = null;
let cachedDefaultSkillRefs: Map<string, ResolvedBuiltinSkillRef> | null = null;

function parseManifest(raw: string, pathLabel: string): BuiltinBundleSpec[] {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${pathLabel}: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || parsed.schema !== 1 || !Array.isArray(parsed.bundles)) {
    throw new Error(`Invalid bundles manifest schema in ${pathLabel}`);
  }
  const seen = new Set<string>();
  const out: BuiltinBundleSpec[] = [];
  for (const entry of parsed.bundles) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid bundle entry in ${pathLabel}`);
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!BUNDLE_ID_PATTERN.test(id) || seen.has(id)) {
      throw new Error(`Invalid or duplicate bundle id "${id}" in ${pathLabel}`);
    }
    seen.add(id);
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id;
    const description = typeof entry.description === 'string' ? entry.description.trim() : '';
    if (!Array.isArray(entry.skills) || !entry.skills.length) {
      throw new Error(`Bundle "${id}" must list at least one skill in ${pathLabel}`);
    }
    const skills: string[] = [];
    for (const slug of entry.skills) {
      if (typeof slug !== 'string' || !SKILL_SLUG_PATTERN.test(slug)) {
        throw new Error(`Invalid skill slug "${String(slug)}" in bundle "${id}"`);
      }
      if (!skills.includes(slug)) skills.push(slug);
    }
    const defaultRoles: string[] = Array.isArray(entry.default_roles)
      ? (entry.default_roles as unknown[]).filter((r): r is string => typeof r === 'string' && BUNDLE_ID_PATTERN.test(r))
      : [];
    const serviceRoles: string[] = Array.isArray(entry.service_roles)
      ? (entry.service_roles as unknown[]).filter((r): r is string => typeof r === 'string' && BUNDLE_ID_PATTERN.test(r))
      : [];
    const requiredServiceRoles: string[] = Array.isArray(entry.required_service_roles)
      ? (entry.required_service_roles as unknown[]).filter((r): r is string => typeof r === 'string' && BUNDLE_ID_PATTERN.test(r))
      : [];
    let channels: ServiceChannelKind[] | undefined;
    if (entry.channels !== undefined) {
      if (!Array.isArray(entry.channels) || entry.channels.some((c: unknown) => !ALLOWED_CHANNELS.has(c as ServiceChannelKind))) {
        throw new Error(`Invalid channels in bundle "${id}"`);
      }
      channels = [...new Set(entry.channels as ServiceChannelKind[])];
    }
    out.push({
      id,
      name,
      description,
      skills,
      default_roles: [...new Set(defaultRoles)],
      service_roles: [...new Set(serviceRoles)],
      ...(requiredServiceRoles.length ? { required_service_roles: [...new Set(requiredServiceRoles)] } : {}),
      ...(channels ? { channels } : {}),
    });
  }
  return out;
}

/**
 * Loads the built-in skill bundles declaration from `skills/bundles.json` (honoring `BOT_SKILLS_DIR` or explicit root,
 * falling back to the packaged `skills/bundles.json` when an override directory only overrides skill files).
 */
export function loadBuiltinBundles(root?: string | URL): BuiltinBundleSpec[] {
  const useDefaultCache = root === undefined && !process.env.BOT_SKILLS_DIR?.trim();
  if (useDefaultCache && cachedDefaultBundles) return cachedDefaultBundles;
  const rootDir = builtinSkillsRootPath(root);
  const candidate = join(rootDir, 'bundles.json');
  const manifestPath = existsSync(candidate) ? candidate : DEFAULT_MANIFEST_PATH;
  const bundles = parseManifest(readFileSync(manifestPath, 'utf8'), manifestPath);
  if (useDefaultCache) cachedDefaultBundles = bundles;
  return bundles;
}

/** Built-in bundles offered to project roles (e.g. `planning`, `ci-gates`, `dev-practices`, `project-cognition`, `issue-review`, `scenario-acceptance`). Excludes channel-scoped and service-role-only bundles. */
export function projectBuiltinBundles(root?: string | URL): BuiltinBundleSpec[] {
  return loadBuiltinBundles(root).filter(b => !b.channels?.length && (b.default_roles.length > 0 || !b.service_roles.length));
}

/** Built-in bundles offered to service roles (management assistant & Feishu group assistants). */
export function serviceBuiltinBundles(root?: string | URL): BuiltinBundleSpec[] {
  return loadBuiltinBundles(root);
}

/** Default built-in bundle IDs bound to one project role (`follows_default` and new default configs). */
export function defaultProjectRoleBundleIds(roleId: string, root?: string | URL): string[] {
  return projectBuiltinBundles(root)
    .filter(bundle => bundle.default_roles.includes(roleId))
    .map(bundle => bundle.id);
}

/** Default built-in bundle IDs bound to one service role (`management-assistant`, `group-assistant`, or legacy `repository-assistant`). */
export function defaultServiceRoleBundleIds(serviceRoleId: string, root?: string | URL): string[] {
  const effectiveRoleId = serviceRoleId === 'repository-assistant' ? 'group-assistant' : serviceRoleId;
  return loadBuiltinBundles(root)
    .filter(bundle => bundle.service_roles.includes(effectiveRoleId))
    .map(bundle => bundle.id);
}

/** Lightweight built-in quick-select presets shown in the project role editor (derived from `skills/bundles.json`). */
export function projectBuiltinSkillPresets(root?: string | URL): BuiltinSkillPreset[] {
  return projectBuiltinBundles(root).map(bundle => ({
    id: bundle.id,
    name: bundle.name,
    description: bundle.description,
    skills: [...bundle.skills],
    skill_ids: bundle.skills.map(slug => builtinSkillId(slug)),
    default_roles: [...bundle.default_roles],
  }));
}

/** Default built-in skill slugs directly bound to one project role (`follows_default` and new default configs). */
export function defaultProjectRoleSkillSlugs(roleId: string, root?: string | URL): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const bundle of projectBuiltinBundles(root)) {
    if (!bundle.default_roles.includes(roleId)) continue;
    for (const slug of bundle.skills) {
      if (seen.has(slug)) continue;
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

/** Default built-in skill slugs directly bound to one service role (`management-assistant`, `group-assistant`, or legacy `repository-assistant`). */
export function defaultServiceRoleSkillSlugs(serviceRoleId: string, root?: string | URL): string[] {
  const effectiveRoleId = serviceRoleId === 'repository-assistant' ? 'group-assistant' : serviceRoleId;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const bundle of loadBuiltinBundles(root)) {
    if (!bundle.service_roles.includes(effectiveRoleId)) continue;
    for (const slug of bundle.skills) {
      if (seen.has(slug)) continue;
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

/**
 * Built-in core platform SOP skill slugs always attached to a service role even when a binding has saved a custom
 * explicit `skill_ids` list (prevents migrated SOP rules from disappearing on existing custom bindings).
 */
export function requiredServiceRoleSkillSlugs(serviceRoleId: string, root?: string | URL): string[] {
  const effectiveRoleId = serviceRoleId === 'repository-assistant' ? 'group-assistant' : serviceRoleId;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const bundle of loadBuiltinBundles(root)) {
    if (!bundle.required_service_roles?.includes(effectiveRoleId)) continue;
    for (const slug of bundle.skills) {
      if (seen.has(slug)) continue;
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

/** Flattened built-in service skills derived from `skills/bundles.json`, with optional channel restrictions. */
export function serviceBuiltinSkills(root?: string | URL): ServiceBuiltinSkillSpec[] {
  const bySlug = new Map<string, ServiceBuiltinSkillSpec>();
  for (const bundle of loadBuiltinBundles(root)) {
    for (const slug of bundle.skills) {
      const existing = bySlug.get(slug);
      const channels = bundle.channels?.length ? [...bundle.channels] : null;
      if (existing) {
        for (const sr of bundle.service_roles) {
          if (!existing.default_service_roles.includes(sr)) existing.default_service_roles.push(sr);
        }
        if (existing.channels && channels) {
          existing.channels = [...new Set([...existing.channels, ...channels])];
        } else {
          existing.channels = null;
        }
        continue;
      }
      const label = BUILTIN_SKILL_LABELS[slug];
      bySlug.set(slug, {
        id: slug,
        skill_id: builtinSkillId(slug),
        name: label?.name ?? bundle.name ?? slug,
        description: label?.description ?? bundle.description ?? '',
        channels,
        default_service_roles: [...bundle.service_roles],
      });
    }
  }
  return [...bySlug.values()];
}

/** Filters built-in service skill slugs by runtime channel capability (e.g. drops `feishu-cards` on `web` turns). */
export function filterSkillsForChannel(skillSlugs: readonly string[], channel: ServiceChannelKind, root?: string | URL): ServiceBuiltinSkillSpec[] {
  const bySlug = new Map(serviceBuiltinSkills(root).map(spec => [spec.id, spec]));
  const result: ServiceBuiltinSkillSpec[] = [];
  const seen = new Set<string>();
  for (const slug of skillSlugs) {
    if (seen.has(slug)) continue;
    const spec = bySlug.get(slug);
    if (!spec) continue;
    if (spec.channels?.length && !spec.channels.includes(channel)) continue;
    seen.add(slug);
    result.push(spec);
  }
  return result;
}

function buildSkillRefFromDisk(slug: string, root?: string | URL): ResolvedBuiltinSkillRef {
  const rawEntries = readBuiltinSkillDirectory(slug, root);
  const inputs = rawEntries.map(entry => classifySkillBlob(entry.path, entry.data, entry.executable));
  const validated = validateSkillFiles(inputs, { field: `builtin:${slug}` });
  return {
    skill_id: builtinSkillId(slug),
    version: 1,
    slug,
    origin: 'builtin',
    content_hash: validated.content_hash,
  };
}

/** Resolves one `builtin:<slug>` skill reference to its latest registered version in `store` (or disk v1 fallback). */
export function resolveBuiltinSkillRef(store: Store | undefined, slug: string, root?: string | URL): ResolvedBuiltinSkillRef {
  if (!store) {
    const useCache = root === undefined && !process.env.BOT_SKILLS_DIR?.trim();
    if (useCache) {
      cachedDefaultSkillRefs ??= new Map();
      const hit = cachedDefaultSkillRefs.get(slug);
      if (hit) return hit;
      const built = buildSkillRefFromDisk(slug);
      cachedDefaultSkillRefs.set(slug, built);
      return built;
    }
    return buildSkillRefFromDisk(slug, root);
  }
  const id = builtinSkillId(slug);
  const resolved = builtinSkillEntry(store, id);
  if (!resolved) return buildSkillRefFromDisk(slug, root);
  return {
    skill_id: id,
    version: resolved.version.version,
    slug,
    origin: 'builtin',
    content_hash: resolved.version.content_hash,
  };
}

/** Resolves all default direct `skill_refs` for one project role against the latest built-in skill versions. */
export function defaultProjectRoleSkillRefs(store: Store | undefined, roleId: string, root?: string | URL): ResolvedBuiltinSkillRef[] {
  return defaultProjectRoleSkillSlugs(roleId, root).map(slug => resolveBuiltinSkillRef(store, slug, root));
}

/** Filters a list of built-in bundle IDs by runtime channel capability (e.g. drops `feishu-cards` on `web` turns). */
export function filterBundlesForChannel(bundleIds: readonly string[], channel: ServiceChannelKind, root?: string | URL): BuiltinBundleSpec[] {
  const byId = new Map(loadBuiltinBundles(root).map(b => [b.id, b]));
  const result: BuiltinBundleSpec[] = [];
  const seen = new Set<string>();
  for (const id of bundleIds) {
    if (seen.has(id)) continue;
    const spec = byId.get(id);
    if (!spec) continue;
    if (spec.channels?.length && !spec.channels.includes(channel)) continue;
    seen.add(id);
    result.push(spec);
  }
  return result;
}

function buildBundleFromDisk(bundle: BuiltinBundleSpec, root?: string | URL): ResolvedBuiltinBundle {
  const items: ResolvedBuiltinBundle['source']['items'] = [];
  const fullFiles: ResolvedBuiltinBundle['fullFiles'] = [];
  for (const slug of bundle.skills) {
    const rawEntries = readBuiltinSkillDirectory(slug, root);
    const inputs = rawEntries.map(entry => classifySkillBlob(entry.path, entry.data, entry.executable));
    const validated = validateSkillFiles(inputs, { field: `builtin:${slug}` });
    items.push({
      skill_id: builtinSkillId(slug),
      version: 1,
      slug,
      origin: 'builtin',
      content_hash: validated.content_hash,
    });
    for (const file of validated.files) {
      fullFiles.push({
        path: `${slug}/${file.path}`,
        sha256: file.sha256,
        bytes: file.bytes,
        content: file.content,
        ...(file.encoding === 'base64' ? { encoding: 'base64' as const } : {}),
        ...(file.executable ? { executable: true } : {}),
      });
    }
  }
  fullFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const files = fullFiles.map(({ path, sha256: digest, bytes }) => ({ path, sha256: digest, bytes }));
  const source: ResolvedBuiltinBundle['source'] = { type: 'library', origin: 'builtin', builtin_id: bundle.id, items };
  const content_hash = sha256(JSON.stringify({ source, files }));
  return { id: bundle.id, name: bundle.name, origin: 'builtin', revision: 1, content_hash, source, files, fullFiles };
}

/**
 * Resolves one built-in bundle against the latest registered `builtin:<slug>` versions in `store`
 * (or against packaged disk `skills/` when `store` is omitted, producing the identical hash for fresh v1 installs).
 */
export function resolveBuiltinBundle(store: Store | undefined, bundle: BuiltinBundleSpec, root?: string | URL): ResolvedBuiltinBundle {
  if (!store) {
    const useCache = root === undefined && !process.env.BOT_SKILLS_DIR?.trim();
    if (useCache) {
      cachedDefaultFileSnapshot ??= new Map();
      const hit = cachedDefaultFileSnapshot.get(bundle.id);
      if (hit) return hit;
      const built = buildBundleFromDisk(bundle);
      cachedDefaultFileSnapshot.set(bundle.id, built);
      return built;
    }
    return buildBundleFromDisk(bundle, root);
  }

  const items: ResolvedBuiltinBundle['source']['items'] = [];
  const fullFiles: ResolvedBuiltinBundle['fullFiles'] = [];
  for (const slug of bundle.skills) {
    const id = builtinSkillId(slug);
    const resolved = builtinSkillEntry(store, id);
    if (!resolved) {
      // Fallback to disk if called on an uninitialized test fixture or partial override directory.
      const disk = buildBundleFromDisk({ ...bundle, skills: [slug] }, root);
      items.push(...disk.source.items);
      fullFiles.push(...disk.fullFiles);
      continue;
    }
    items.push({
      skill_id: id,
      version: resolved.version.version,
      slug,
      origin: 'builtin',
      content_hash: resolved.version.content_hash,
    });
    for (const file of resolved.version.files) {
      fullFiles.push({
        path: `${slug}/${file.path}`,
        sha256: file.sha256,
        bytes: file.bytes,
        content: file.content,
        ...(file.encoding === 'base64' ? { encoding: 'base64' as const } : {}),
        ...(file.executable ? { executable: true } : {}),
      });
    }
  }
  fullFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const files = fullFiles.map(({ path, sha256: digest, bytes }) => ({ path, sha256: digest, bytes }));
  const source: ResolvedBuiltinBundle['source'] = { type: 'library', origin: 'builtin', builtin_id: bundle.id, items };
  const content_hash = sha256(JSON.stringify({ source, files }));
  return { id: bundle.id, name: bundle.name, origin: 'builtin', revision: 1, content_hash, source, files, fullFiles };
}

/** Builds all built-in project bundles pinned to the latest built-in skill versions. */
export function buildDefaultProjectBundles(store?: Store, root?: string | URL): ResolvedBuiltinBundle[] {
  return projectBuiltinBundles(root).map(bundle => resolveBuiltinBundle(store, bundle, root));
}

function latestBuiltinSkills(store: Store): Map<string, { version: number; slug: string; name: string }> {
  return new Map(builtinSkillEntries(store).map(({ skill }) => [skill.id, { version: skill.latest_version, slug: skill.slug, name: skill.name }]));
}

/**
 * Inspects saved project skill bundles and reports any pinned `builtin:<slug>@vN` item whose library skill
 * now has a newer `latest_version > N` so the console can prompt a one-click upgrade (Decision 3).
 */
export function detectBuiltinBundleUpgrades(
  store: Store,
  bundles: readonly { id: string; source: any }[],
): BuiltinBundleUpgradeNotice[] {
  if (!bundles.length) return [];
  const latestMap = latestBuiltinSkills(store);
  const notices: BuiltinBundleUpgradeNotice[] = [];
  for (const bundle of bundles) {
    if (bundle.source?.type !== 'library' || !Array.isArray(bundle.source.items)) continue;
    const upgrades: BuiltinBundleUpgradeItem[] = [];
    for (const item of bundle.source.items) {
      if (typeof item?.skill_id !== 'string' || !item.skill_id.startsWith('builtin:')) continue;
      const latest = latestMap.get(item.skill_id);
      const pinnedVersion = Number(item.version ?? 0);
      if (latest && latest.version > pinnedVersion) {
        upgrades.push({
          skill_id: item.skill_id,
          slug: latest.slug,
          name: latest.name,
          pinned_version: pinnedVersion,
          latest_version: latest.version,
        });
      }
    }
    if (upgrades.length) notices.push({ bundle_id: bundle.id, upgrades });
  }
  return notices;
}

/**
 * Inspects saved project roles' direct `skill_refs` and reports any pinned `builtin:<slug>@vN` whose library skill
 * now has a newer `latest_version > N` so the console can prompt a one-click upgrade without silent overwrites.
 */
export function detectBuiltinSkillUpgrades(
  store: Store,
  roles: readonly { role_id: string; skill_refs?: readonly { skill_id: string; version: number }[] }[],
): BuiltinSkillUpgradeNotice[] {
  if (!roles.length) return [];
  const latestMap = latestBuiltinSkills(store);
  const grouped = new Map<string, BuiltinSkillUpgradeNotice>();
  for (const role of roles) {
    if (!Array.isArray(role.skill_refs)) continue;
    for (const ref of role.skill_refs) {
      if (typeof ref?.skill_id !== 'string' || !ref.skill_id.startsWith('builtin:')) continue;
      const latest = latestMap.get(ref.skill_id);
      const pinnedVersion = Number(ref.version ?? 0);
      if (!latest || latest.version <= pinnedVersion) continue;
      const existing = grouped.get(ref.skill_id);
      if (existing) {
        if (!existing.role_ids.includes(role.role_id)) existing.role_ids.push(role.role_id);
        existing.role_versions[role.role_id] = pinnedVersion;
        if (pinnedVersion < existing.pinned_version) existing.pinned_version = pinnedVersion;
      } else {
        grouped.set(ref.skill_id, {
          skill_id: ref.skill_id,
          slug: latest.slug,
          name: latest.name,
          pinned_version: pinnedVersion,
          latest_version: latest.version,
          role_ids: [role.role_id],
          role_versions: { [role.role_id]: pinnedVersion },
        });
      }
    }
  }
  return [...grouped.values()];
}

/** Classifies a project skill bundle as unmodified built-in, modified built-in, or custom project bundle. */
export function classifyProjectBundle(bundle: { id: string; source: any }, root?: string | URL): 'builtin' | 'builtin_modified' | 'project' {
  const declared = projectBuiltinBundles(root).find(b => b.id === bundle.id);
  if (!declared) return 'project';
  if (bundle.source?.type !== 'library' || !Array.isArray(bundle.source.items)) return 'builtin_modified';
  const expectedIds = declared.skills.map(s => builtinSkillId(s)).sort();
  const actualIds = bundle.source.items
    .map((item: any) => String(item?.skill_id ?? ''))
    .filter(Boolean)
    .sort();
  return JSON.stringify(expectedIds) === JSON.stringify(actualIds) ? 'builtin' : 'builtin_modified';
}
