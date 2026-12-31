import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Row, Store } from '../storage/database.js';
import { oldSql } from '../db/old-sql.js';
import { fail, fields, type Json } from '../core/security.js';

export const BUILTIN_BOARD_TABS = ['overview', 'management', 'issues', 'prs', 'ci'] as const;
export type BuiltinBoardTabId = (typeof BUILTIN_BOARD_TABS)[number];

export const BOARD_MANAGEMENT_READ_QUERIES = [
  'preview_board_extension_change',
  'get_board_report',
] as const;

export const BOARD_MANAGEMENT_READ_QUERY_SET = new Set<string>(BOARD_MANAGEMENT_READ_QUERIES);

export const BOARD_MANAGEMENT_QUERIES = [
  'get_board_config',
  'list_board_scripts',
  'read_board_script',
  'list_board_data',
  'read_board_data',
  'list_board_oidc_rules',
  'list_board_oidc_uploads',
  'list_board_task_data_rules',
  'list_board_task_data_writes',
  'list_board_extensions',
  'get_board_extension',
  'list_board_extension_runs',
  ...BOARD_MANAGEMENT_READ_QUERIES,
] as const;

export const BOARD_MANAGEMENT_COMMANDS = [
  'board.settings.update',
  'board.script.save',
  'board.script.delete',
  'board.data.save',
  'board.data.delete',
  'board.oidc_rule.save',
  'board.oidc_rule.delete',
  'board.task_data_rule.save',
  'board.task_data_rule.delete',
  'board.extension.save',
  'board.extension.run',
  'board.extension.delete',
  'board.report.roadmap.save',
  'board.report.period.save',
  'board.report.period.rollover',
  'board.report.period.delete',
  'board.report.cycle.start',
  'board.report.cycle.sync_inherited',
] as const;

export const BOARD_MANAGEMENT_QUERY_SET = new Set<string>(BOARD_MANAGEMENT_QUERIES);
export const BOARD_MANAGEMENT_COMMAND_SET = new Set<string>(BOARD_MANAGEMENT_COMMANDS);

export const BOARD_EXTENSION_LIMITS = {
  max_extensions_per_repo: 24,
  slug_max_length: 32,
  title_max_length: 64,
  command_max_length: 500,
  output_dir_max_length: 240,
  default_timeout_seconds: 180,
  min_timeout_seconds: 10,
  max_timeout_seconds: 900,
  default_cooldown_ms: 300_000,
  min_cooldown_ms: 0,
  max_cooldown_ms: 86_400_000,
  default_max_output_bytes: 50 * 1024 * 1024,
  min_max_output_bytes: 64 * 1024,
  max_output_bytes_project_admin: 50 * 1024 * 1024,
  max_output_bytes_super_admin: 200 * 1024 * 1024,
  max_output_files: 5000,
  max_single_output_file_bytes: 24 * 1024 * 1024,
  max_state_bytes: 20 * 1024 * 1024,
  max_state_files: 500,
  max_webhooks_per_extension: 10,
  max_paths_per_webhook: 32,
  max_ssh_targets_per_extension: 16,
  max_runs_retained_per_extension: 100,
} as const;

export interface BuiltinBoardTabConfig {
  id: BuiltinBoardTabId;
  enabled: boolean;
}

export interface BranchLineHistoricalRef {
  ref: string;
  before: string;
}

export interface BranchLineConfig {
  key: string;
  ref: string;
  historical_refs?: BranchLineHistoricalRef[];
}

export interface ProjectBoardConfig {
  title_label: string | null;
  stale_days: number;
  review_sla_days: number;
  pr_idle_days: number;
  branch_lines: BranchLineConfig[];
  internal_contributors: string[];
  builtin_tabs: BuiltinBoardTabConfig[];
}

export interface StoredProjectBoardSettings {
  repository_id: string;
  enabled_explicit: boolean;
  enabled: boolean | null;
  revision: number;
  updated_at: string | null;
  updated_by: string | null;
  config: ProjectBoardConfig;
  internal_contributors_explicit: boolean;
}

export const BOARD_CONFIG_LIMITS = {
  title_label_max: 64,
  stale_days: [1, 3650] as const,
  review_sla_days: [1, 365] as const,
  pr_idle_days: [1, 3650] as const,
  max_branch_lines: 20,
  max_historical_refs_per_line: 10,
  max_internal_contributors: 500,
};

const BUILTIN_TAB_SET = new Set<string>(BUILTIN_BOARD_TABS);
const BRANCH_KEY_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const GITHUB_LOGIN_RE = /^(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]{0,37}[a-zA-Z0-9])(?:\[bot\])?$/;
const ISO_TZ_RE = /(?:Z|[+-]\d{2}:\d{2})$/;

function isValidBranchRef(ref: string): boolean {
  if (!ref || ref.length > 128) return false;
  if (/[\x00-\x20\x7f~^:?*[\]\\]/.test(ref)) return false;
  if (ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.') || ref.includes('//') || ref.includes('..') || ref.includes('@{')) return false;
  const segments = ref.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg.startsWith('.') || seg.endsWith('.lock'))) return false;
  return true;
}

function normalizeIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !ISO_TZ_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function defaultProjectBoardConfig(bundledContributors: readonly string[] = []): ProjectBoardConfig {
  return {
    title_label: null,
    stale_days: 30,
    review_sla_days: 3,
    pr_idle_days: 14,
    branch_lines: [],
    internal_contributors: [...bundledContributors],
    builtin_tabs: BUILTIN_BOARD_TABS.map(id => ({ id, enabled: true })),
  };
}

let cachedBundledContributors: Record<string, string[]> | null = null;
export function bundledInternalContributors(fullName: string | undefined): string[] {
  if (!fullName) return [];
  if (cachedBundledContributors === null) {
    cachedBundledContributors = {};
    try {
      const file = resolve('public-board/config/internal-contributors.json');
      if (existsSync(file)) {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [repo, logins] of Object.entries(parsed)) {
            if (Array.isArray(logins)) {
              cachedBundledContributors[repo.toLowerCase()] = logins.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
            }
          }
        }
      }
    } catch {
      cachedBundledContributors = {};
    }
  }
  return [...(cachedBundledContributors[fullName.toLowerCase()] ?? [])];
}

function normalizeBuiltinTabsSafe(raw: unknown): BuiltinBoardTabConfig[] {
  const seen = new Set<BuiltinBoardTabId>();
  const out: BuiltinBoardTabConfig[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const id = (entry as Record<string, unknown>).id;
      if (typeof id !== 'string' || !BUILTIN_TAB_SET.has(id) || seen.has(id as BuiltinBoardTabId)) continue;
      const enabled = (entry as Record<string, unknown>).enabled !== false;
      seen.add(id as BuiltinBoardTabId);
      out.push({ id: id as BuiltinBoardTabId, enabled });
    }
  }
  for (const id of BUILTIN_BOARD_TABS) {
    if (seen.has(id)) continue;
    if (id === 'management') {
      const overviewIdx = out.findIndex(tab => tab.id === 'overview');
      if (overviewIdx >= 0) {
        out.splice(overviewIdx + 1, 0, { id, enabled: true });
        continue;
      }
    }
    out.push({ id, enabled: true });
  }
  if (!out.some(tab => tab.enabled)) out[0]!.enabled = true;
  return out;
}

function normalizeBranchLinesSafe(raw: unknown): BranchLineConfig[] {
  if (!Array.isArray(raw)) return [];
  const out: BranchLineConfig[] = [];
  const keys = new Set<string>();
  const refs = new Set<string>();
  for (const entry of raw) {
    if (out.length >= BOARD_CONFIG_LIMITS.max_branch_lines) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const key = typeof item.key === 'string' ? item.key.trim() : '';
    const ref = typeof item.ref === 'string' ? item.ref.trim() : '';
    if (!BRANCH_KEY_RE.test(key) || !isValidBranchRef(ref) || keys.has(key) || refs.has(ref)) continue;
    keys.add(key);
    refs.add(ref);
    const line: BranchLineConfig = { key, ref };
    if (Array.isArray(item.historical_refs)) {
      const aliases: BranchLineHistoricalRef[] = [];
      for (const h of item.historical_refs) {
        if (aliases.length >= BOARD_CONFIG_LIMITS.max_historical_refs_per_line) break;
        if (!h || typeof h !== 'object' || Array.isArray(h)) continue;
        const hRef = typeof (h as Record<string, unknown>).ref === 'string' ? ((h as Record<string, unknown>).ref as string).trim() : '';
        const before = normalizeIsoTimestamp((h as Record<string, unknown>).before);
        if (!isValidBranchRef(hRef) || !before) continue;
        if (!aliases.some(a => a.ref === hRef && a.before === before)) aliases.push({ ref: hRef, before });
      }
      if (aliases.length) line.historical_refs = aliases;
    }
    out.push(line);
  }
  return out;
}

function normalizeContributorsSafe(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= BOARD_CONFIG_LIMITS.max_internal_contributors) break;
    if (typeof item !== 'string') continue;
    const login = item.trim();
    if (!GITHUB_LOGIN_RE.test(login)) continue;
    const lower = login.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(login);
  }
  return out;
}

/** Parse and normalize persisted config_json safely (never throws on corrupt or legacy rows). */
export function normalizeStoredBoardConfig(rawJson: unknown, fullName?: string): { config: ProjectBoardConfig; internalContributorsExplicit: boolean } {
  const defaults = defaultProjectBoardConfig(bundledInternalContributors(fullName));
  let parsed: Record<string, unknown> = {};
  if (typeof rawJson === 'string' && rawJson.trim()) {
    try {
      const value = JSON.parse(rawJson);
      if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  } else if (rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson)) {
    parsed = rawJson as Record<string, unknown>;
  }

  let titleLabel: string | null = defaults.title_label;
  if (typeof parsed.title_label === 'string') {
    const trimmed = parsed.title_label.trim();
    if (trimmed && trimmed.length <= BOARD_CONFIG_LIMITS.title_label_max && !/[\x00-\x1f\x7f]/.test(trimmed)) {
      titleLabel = trimmed;
    }
  }

  const boundedInt = (value: unknown, fallback: number, [min, max]: readonly [number, number]) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;

  const internalContributorsExplicit = Array.isArray(parsed.internal_contributors);
  return {
    internalContributorsExplicit,
    config: {
      title_label: titleLabel,
      stale_days: boundedInt(parsed.stale_days, defaults.stale_days, BOARD_CONFIG_LIMITS.stale_days),
      review_sla_days: boundedInt(parsed.review_sla_days, defaults.review_sla_days, BOARD_CONFIG_LIMITS.review_sla_days),
      pr_idle_days: boundedInt(parsed.pr_idle_days, defaults.pr_idle_days, BOARD_CONFIG_LIMITS.pr_idle_days),
      branch_lines: normalizeBranchLinesSafe(parsed.branch_lines),
      internal_contributors: internalContributorsExplicit
        ? normalizeContributorsSafe(parsed.internal_contributors)
        : defaults.internal_contributors,
      builtin_tabs: normalizeBuiltinTabsSafe(parsed.builtin_tabs),
    },
  };
}

/** Validate and merge incoming API update payload against existing config. Passing internal_contributors: null reverts to bundled defaults. */
export function parseProjectBoardConfigInput(input: Json, existing: ProjectBoardConfig, fullName?: string): ProjectBoardConfig {
  fields(input, [
    'expected_revision',
    'title_label',
    'stale_days',
    'review_sla_days',
    'pr_idle_days',
    'branch_lines',
    'internal_contributors',
    'builtin_tabs',
  ]);

  let title_label = existing.title_label;
  if (input.title_label !== undefined) {
    if (input.title_label === null) {
      title_label = null;
    } else if (typeof input.title_label !== 'string') {
      fail(400, 'invalid_board_title_label', 'title_label');
    } else {
      const trimmed = input.title_label.trim();
      if (!trimmed) title_label = null;
      else if (trimmed.length > BOARD_CONFIG_LIMITS.title_label_max || /[\x00-\x1f\x7f]/.test(trimmed)) {
        fail(400, 'invalid_board_title_label', 'title_label');
      } else {
        title_label = trimmed;
      }
    }
  }

  const readBoundedInt = (raw: unknown, fallback: number, [min, max]: readonly [number, number], code: string, fieldName: string): number => {
    if (raw === undefined) return fallback;
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
      return fail(400, code, fieldName);
    }
    return raw;
  };

  const stale_days = readBoundedInt(input.stale_days, existing.stale_days, BOARD_CONFIG_LIMITS.stale_days, 'invalid_board_stale_days', 'stale_days');
  const review_sla_days = readBoundedInt(input.review_sla_days, existing.review_sla_days, BOARD_CONFIG_LIMITS.review_sla_days, 'invalid_board_review_sla_days', 'review_sla_days');
  const pr_idle_days = readBoundedInt(input.pr_idle_days, existing.pr_idle_days, BOARD_CONFIG_LIMITS.pr_idle_days, 'invalid_board_pr_idle_days', 'pr_idle_days');

  let branch_lines = existing.branch_lines;
  if (input.branch_lines !== undefined) {
    if (!Array.isArray(input.branch_lines) || input.branch_lines.length > BOARD_CONFIG_LIMITS.max_branch_lines) {
      return fail(400, 'invalid_branch_lines', 'branch_lines');
    }
    const keys = new Set<string>();
    const refs = new Set<string>();
    branch_lines = [];
    for (const rawEntry of input.branch_lines) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        return fail(400, 'invalid_branch_lines', 'branch_lines');
      }
      const entry = rawEntry as Json;
      fields(entry, ['key', 'ref', 'historical_refs']);
      if (typeof entry.key !== 'string') return fail(400, 'invalid_branch_line_key', 'branch_lines');
      if (typeof entry.ref !== 'string') return fail(400, 'invalid_branch_line_ref', 'branch_lines');
      const key = entry.key.trim();
      const ref = entry.ref.trim();
      if (!BRANCH_KEY_RE.test(key)) return fail(400, 'invalid_branch_line_key', 'branch_lines');
      if (!isValidBranchRef(ref)) return fail(400, 'invalid_branch_line_ref', 'branch_lines');
      if (keys.has(key)) return fail(400, 'duplicate_branch_line_key', 'branch_lines');
      if (refs.has(ref)) return fail(400, 'duplicate_branch_line_ref', 'branch_lines');
      keys.add(key);
      refs.add(ref);
      const line: BranchLineConfig = { key, ref };
      if (entry.historical_refs !== undefined) {
        if (!Array.isArray(entry.historical_refs) || entry.historical_refs.length > BOARD_CONFIG_LIMITS.max_historical_refs_per_line) {
          return fail(400, 'invalid_branch_line_historical_refs', 'branch_lines');
        }
        const aliases: BranchLineHistoricalRef[] = [];
        for (const rawHist of entry.historical_refs) {
          if (!rawHist || typeof rawHist !== 'object' || Array.isArray(rawHist)) {
            return fail(400, 'invalid_branch_line_historical_refs', 'branch_lines');
          }
          const hist = rawHist as Json;
          fields(hist, ['ref', 'before']);
          const hRef = typeof hist.ref === 'string' ? hist.ref.trim() : '';
          const before = normalizeIsoTimestamp(hist.before);
          if (!isValidBranchRef(hRef) || !before) {
            return fail(400, 'invalid_branch_line_historical_refs', 'branch_lines');
          }
          if (!aliases.some(a => a.ref === hRef && a.before === before)) {
            aliases.push({ ref: hRef, before });
          }
        }
        if (aliases.length) line.historical_refs = aliases;
      }
      branch_lines.push(line);
    }
  }

  let internal_contributors = existing.internal_contributors;
  if (input.internal_contributors === null) {
    internal_contributors = bundledInternalContributors(fullName);
  } else if (input.internal_contributors !== undefined) {
    if (!Array.isArray(input.internal_contributors) || input.internal_contributors.length > BOARD_CONFIG_LIMITS.max_internal_contributors) {
      return fail(400, 'invalid_internal_contributors', 'internal_contributors');
    }
    const seen = new Set<string>();
    internal_contributors = [];
    for (const rawLogin of input.internal_contributors) {
      if (typeof rawLogin !== 'string') return fail(400, 'invalid_internal_contributors', 'internal_contributors');
      const login = rawLogin.trim();
      if (!GITHUB_LOGIN_RE.test(login)) return fail(400, 'invalid_internal_contributors', 'internal_contributors');
      const lower = login.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      internal_contributors.push(login);
    }
  }

  let builtin_tabs = existing.builtin_tabs;
  if (input.builtin_tabs !== undefined) {
    if (!Array.isArray(input.builtin_tabs) || input.builtin_tabs.length !== BUILTIN_BOARD_TABS.length) {
      return fail(400, 'invalid_builtin_tabs', 'builtin_tabs');
    }
    const seen = new Set<string>();
    builtin_tabs = [];
    for (const rawTab of input.builtin_tabs) {
      if (!rawTab || typeof rawTab !== 'object' || Array.isArray(rawTab)) {
        return fail(400, 'invalid_builtin_tabs', 'builtin_tabs');
      }
      const tab = rawTab as Json;
      fields(tab, ['id', 'enabled']);
      if (typeof tab.id !== 'string' || !BUILTIN_TAB_SET.has(tab.id) || seen.has(tab.id)) {
        return fail(400, 'invalid_builtin_tabs', 'builtin_tabs');
      }
      if (typeof tab.enabled !== 'boolean') {
        return fail(400, 'invalid_builtin_tabs', 'builtin_tabs');
      }
      seen.add(tab.id);
      builtin_tabs.push({ id: tab.id as BuiltinBoardTabId, enabled: tab.enabled });
    }
    if (!builtin_tabs.some(tab => tab.enabled)) {
      return fail(400, 'at_least_one_tab_required', 'builtin_tabs');
    }
  }

  return {
    title_label,
    stale_days,
    review_sla_days,
    pr_idle_days,
    branch_lines,
    internal_contributors,
    builtin_tabs,
  };
}

/** The settings row of a project, in its old shape (ISO time), or undefined. */
export async function readBoardSettingsRow(store: Store, repositoryId: string): Promise<Row | undefined> {
  return await oldSql(store.pg).get(`SELECT repository_id, enabled, enabled_explicit, config_json, revision, updated_at, updated_by
    FROM public_board_settings WHERE repository_id=?`, repositoryId) as Row | undefined;
}

/** Read a project's stored board settings (config + revision + visibility override). */
export async function readProjectBoardSettings(store: Store, repositoryId: string, fullName?: string): Promise<StoredProjectBoardSettings> {
  return projectBoardSettings(repositoryId, fullName, await readBoardSettingsRow(store, repositoryId));
}

/** A project's board settings from its settings row (none: the defaults). */
export function projectBoardSettings(repositoryId: string, fullName: string | undefined, row: Row | undefined): StoredProjectBoardSettings {
  const { config, internalContributorsExplicit } = normalizeStoredBoardConfig(row?.config_json, fullName);
  const explicit = row ? Number(row.enabled_explicit ?? 1) === 1 : false;
  return {
    repository_id: repositoryId,
    enabled_explicit: explicit,
    enabled: explicit ? Boolean(row!.enabled) : null,
    revision: row && Number.isSafeInteger(Number(row.revision)) && Number(row.revision) >= 1 ? Number(row.revision) : 1,
    updated_at: typeof row?.updated_at === 'string' ? row.updated_at : null,
    updated_by: typeof row?.updated_by === 'string' ? row.updated_by : null,
    config,
    internal_contributors_explicit: internalContributorsExplicit,
  };
}

/** The project, its newest installation row, its newest collection job and its board settings, in one read. */
export async function readProjectBoardRows(store: Store, repositoryId: string) {
  const [row] = await oldSql(store.pg).all(`SELECT r.full_name, i.installed, i.private, j.last_collected_at, j.last_error,
      s.repository_id AS s_repository_id, s.enabled AS s_enabled, s.enabled_explicit AS s_enabled_explicit, s.config_json AS s_config_json,
      s.revision AS s_revision, s.updated_at AS s_updated_at, s.updated_by AS s_updated_by
    FROM repositories r
    LEFT JOIN LATERAL (SELECT installed, private FROM installed_repositories WHERE repository_id=r.id
      ORDER BY installed DESC, synced_at DESC LIMIT 1) i ON true
    LEFT JOIN LATERAL (SELECT last_collected_at, last_error FROM public_board_jobs WHERE repository_id=r.id
      ORDER BY last_collected_at DESC, generation DESC LIMIT 1) j ON true
    LEFT JOIN public_board_settings s ON s.repository_id=r.id
    WHERE r.id=?`, repositoryId);
  if (!row) return undefined;
  const settingsRow = row.s_repository_id == null ? undefined : Object.fromEntries(Object.entries(row)
    .filter(([key]) => key.startsWith('s_')).map(([key, value]) => [key.slice(2), value])) as Row;
  return {
    fullName: String(row.full_name),
    installed: row.installed == null ? undefined : { installed: row.installed, private: row.private },
    job: { last_collected_at: row.last_collected_at, last_error: row.last_error },
    settings: projectBoardSettings(repositoryId, String(row.full_name), settingsRow),
  };
}
