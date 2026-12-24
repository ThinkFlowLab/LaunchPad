import { Redactor } from '../agent/common.js';
import type { ChannelEventFilters } from '../channels/event-catalog.js';
import { matchEventFilters } from '../channels/event-filter.js';
import { fail, fields, type Json } from '../core/security.js';
import { GitHub, revokeInstallationToken } from '../github/client.js';
import {
  CODEOWNERS_CANDIDATE_PATHS,
  matchCodeownersForPaths,
  parseCodeowners,
  readGitHubTeamMembers,
  syncGitHubTeamMembersOnDemand,
  type CachedTeamMember,
  type CodeownerTarget,
} from '../identity/codeowners.js';
import {
  resolveCodeownersForPullRequest,
  resolvePersonalIdentityByPrincipal,
  type ResolvedPrCodeowners,
} from '../identity/personal-identity.js';
import type { Row, Store } from '../storage/database.js';
import { readAccount, readRepository } from '../tasks/repo/reads.js';
import { fromChannelEventItem, matchPathGlob } from './envelope.js';
import {
  extractGitHubUserId,
  extractGitHubUserRef,
  extractMentionsFromEventData,
  type GitHubUserRef,
} from './personal-facts.js';
import { evaluateFilterScript } from './sandbox.js';
import type { CanonicalEventEnvelope, EventFilterResult } from './types.js';

export const PERSONAL_EVENT_FILTER_KEYS = [
  'mentions_me',
  'review_requested_for_me',
  'assigned_to_me',
  'codeowner_me',
  'authored_by_me',
  'exclude_self',
] as const;

export type PersonalEventFilterKey = (typeof PERSONAL_EVENT_FILTER_KEYS)[number];

export const PERSONAL_MATCH_REASONS = [
  'mentions_me',
  'review_requested_for_me',
  'assigned_to_me',
  'codeowner_me',
  'authored_by_me',
] as const;

export type PersonalMatchReason = (typeof PERSONAL_MATCH_REASONS)[number];

export interface PersonalEventFilters {
  mentions_me?: boolean;
  review_requested_for_me?: boolean;
  assigned_to_me?: boolean;
  codeowner_me?: boolean;
  authored_by_me?: boolean;
  /** Defaults to `true` when omitted; set to `false` to include events triggered by yourself. */
  exclude_self?: boolean;
}

export const PERSONAL_EVENT_FILTERS_SCHEMA: Json = {
  type: 'object',
  properties: {
    mentions_me: {
      type: 'boolean',
      description: 'Match when your bound GitHub login or a GitHub team you belong to is @mentioned in the title, body, comment, review, or inline review comment.',
    },
    review_requested_for_me: {
      type: 'boolean',
      description: 'Match when a PR requests review from your bound GitHub account or a GitHub team you belong to.',
    },
    assigned_to_me: {
      type: 'boolean',
      description: 'Match when an Issue or PR is assigned to your bound GitHub account.',
    },
    codeowner_me: {
      type: 'boolean',
      description: 'Match when changed files of a PR match a CODEOWNERS rule pointing to you or your GitHub team on the trusted base branch (fetched lazily only when active).',
    },
    authored_by_me: {
      type: 'boolean',
      description: 'Match when an Issue or PR authored by you receives updates, comments, reviews, or inline comments.',
    },
    exclude_self: {
      type: 'boolean',
      description: 'Exclude events triggered by your own GitHub account (defaults to true).',
    },
  },
  additionalProperties: false,
};

export interface PersonalMatchActor {
  principal_id: string;
  github_user_id: string | null;
  github_login: string | null;
}

export interface PersonalEventInput {
  project_id: string;
  repository?: string | null;
  event_type: string;
  dedup_key?: string;
  created_at?: number;
  payload: Json;
  envelope?: CanonicalEventEnvelope | null;
}

export interface PersonalEventMatchRule {
  events?: readonly string[];
  personal_filters?: PersonalEventFilters | null;
  filters?: ChannelEventFilters | null;
  filter_script?: string | null;
}

export type PersonalMatchStage =
  | 'events'
  | 'exclude_self'
  | 'filters'
  | 'personal_filters'
  | 'script'
  | 'matched';

export interface PersonalEventMatchResult {
  matched: boolean;
  match_reasons: PersonalMatchReason[];
  stage: PersonalMatchStage;
  script_result?: EventFilterResult | null;
}

export interface PersonalCodeownersResolver {
  fetchChangedFiles?: (input: {
    store: Store;
    repository: Row;
    prNumber: number;
    githubUrl?: string;
  }) => Promise<string[]>;
  fetchCodeownersText?: (input: {
    store: Store;
    repository: Row;
    baseRef: string;
    githubUrl?: string;
  }) => Promise<string | null>;
  resolveCodeowners?: (input: {
    store: Store;
    repository: Row;
    prNumber: number;
    baseRef: string;
    existingChangedFiles: readonly string[];
    githubUrl?: string;
  }) => Promise<{ changedFiles: string[]; resolved: ResolvedPrCodeowners | null }>;
}

export interface PersonalEventMatchOptions {
  githubUrl?: string;
  scriptTimeoutMs?: number;
  /**
   * Controls how `unknown` / `error` QuickJS script outcomes are converted to `matched`.
   * - `'fail_closed'` (default): only `decision === 'match'` sets `matched = true`; inspect `script_result` for diagnostics.
   * - `'escalate'`: `match`, `unknown`, and `error` set `matched = true` so callers can escalate/fold them.
   */
  scriptNonMatchPolicy?: 'fail_closed' | 'escalate';
  codeownersResolver?: PersonalCodeownersResolver;
  /** Pre-created shared context so multiple rules evaluating the same event reuse DB & lazy CODEOWNERS lookups. */
  context?: PersonalEventMatchContext;
}

const COMMENT_OR_REVIEW_EVENTS = new Set([
  'issue.commented',
  'issue_comment.created',
  'pull_request.review_submitted',
  'pull_request_review.submitted',
  'pull_request_review_comment.created',
]);

const MAX_PR_CHANGED_FILES = 300;
const MAX_PR_FILE_PAGES = 3;

function nonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function posInt(value: unknown): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function stringArrayValues(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) out.push(item.trim());
  }
  return out;
}

/** Validates and normalizes `personal_filters` for personal subscriptions. */
export function validatePersonalEventFilters(raw: unknown): PersonalEventFilters {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(400, 'personal_event_filter_invalid', 'personal_filters');
  }
  const input = raw as Json;
  fields(input, [...PERSONAL_EVENT_FILTER_KEYS]);

  const out: PersonalEventFilters = {};
  for (const key of PERSONAL_EVENT_FILTER_KEYS) {
    const val = input[key];
    if (val === undefined || val === null) continue;
    if (typeof val !== 'boolean') {
      return fail(400, 'personal_event_filter_invalid', `personal_filters.${key}`);
    }
    if (key === 'exclude_self') {
      out.exclude_self = val;
    } else if (val === true) {
      out[key as Exclude<PersonalEventFilterKey, 'exclude_self'>] = true;
    }
  }
  return out;
}

/** Returns true when at least one positive personal matching condition is enabled. */
export function hasPositivePersonalFilters(filters?: PersonalEventFilters | null): boolean {
  if (!filters) return false;
  return Boolean(
    filters.mentions_me
    || filters.review_requested_for_me
    || filters.assigned_to_me
    || filters.codeowner_me
    || filters.authored_by_me,
  );
}

/** Returns true when a rule requires lazy PR changed-files + trusted base CODEOWNERS resolution. */
export function requiresCodeownersResolution(filters?: PersonalEventFilters | null): boolean {
  return filters?.codeowner_me === true;
}

interface NormalizedIdentity {
  principal_id: string;
  github_user_id: string | null;
  github_login_lower: string | null;
  has_github: boolean;
}

function normalizeIdentity(
  store: Store,
  target: string | PersonalMatchActor,
): NormalizedIdentity {
  if (typeof target === 'string') {
    const profile = resolvePersonalIdentityByPrincipal(store, target);
    const uid = extractGitHubUserId(profile?.github?.github_user_id);
    const login = profile?.github?.login ? profile.github.login.trim().toLowerCase() : null;
    return {
      principal_id: target,
      github_user_id: uid,
      github_login_lower: login || null,
      has_github: Boolean(uid || login),
    };
  }
  const uid = extractGitHubUserId(target.github_user_id);
  const login = target.github_login ? target.github_login.trim().toLowerCase() : null;
  return {
    principal_id: target.principal_id,
    github_user_id: uid,
    github_login_lower: login || null,
    has_github: Boolean(uid || login),
  };
}

/**
 * Matches a GitHub user reference against a LaunchPad user's bound GitHub identity.
 * Always prefers immutable numeric `github_user_id` when both sides carry it (survives username renames and
 * prevents cross-account collisions); falls back to case-insensitive `login` only when either side lacks an ID.
 */
function matchesGitHubIdentity(
  identity: NormalizedIdentity,
  ref: { id?: string | null; login?: string | null },
): boolean {
  if (!identity.has_github) return false;
  const refId = extractGitHubUserId(ref.id);
  if (refId && identity.github_user_id) {
    return refId === identity.github_user_id;
  }
  const refLogin = typeof ref.login === 'string' ? ref.login.trim().toLowerCase() : '';
  if (refLogin && identity.github_login_lower) {
    return refLogin === identity.github_login_lower;
  }
  return false;
}

function extractPrNumberFromEvent(event: PersonalEventInput): number | null {
  const data = event.payload;
  const direct = posInt(data.pr_number);
  if (direct) return direct;
  if (data.is_pull_request === true) {
    return posInt(data.issue_number);
  }
  return null;
}

/**
 * Extracts a trusted PR base-branch hint from normalized event data when available:
 * checks top-level `data.base_branch` first, then matching `data.pull_requests[*].base_ref`
 * (present on `check_run.completed`, `workflow_run.completed`, `check_suite.completed`, etc.).
 */
function extractPrBaseBranchHint(data: Json, prNumber: number): string {
  const direct = nonEmptyString(data.base_branch);
  if (direct) return direct;
  if (Array.isArray(data.pull_requests)) {
    let fallback = '';
    for (const item of data.pull_requests) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const ref = nonEmptyString(obj.base_ref);
      if (!ref) continue;
      if (posInt(obj.number) === prNumber) return ref;
      if (!fallback) fallback = ref;
    }
    if (fallback) return fallback;
  }
  return '';
}

async function fetchPrFilesAndTrustedCodeowners(
  store: Store,
  repository: Row,
  prNumber: number,
  baseRefHint: string,
  existingChangedFiles: readonly string[],
  options: { githubUrl?: string; resolver?: PersonalCodeownersResolver },
): Promise<{ changedFiles: string[]; codeownersText: string | null }> {
  const resolver = options.resolver;
  if (resolver?.fetchChangedFiles || resolver?.fetchCodeownersText) {
    const changedFiles = existingChangedFiles.length > 0
      ? [...existingChangedFiles]
      : resolver.fetchChangedFiles
        ? await resolver.fetchChangedFiles({ store, repository, prNumber, githubUrl: options.githubUrl }).catch(() => [])
        : [];
    if (!changedFiles.length) return { changedFiles: [], codeownersText: null };
    const effectiveBaseRef = baseRefHint
      || (typeof repository.default_branch === 'string' && repository.default_branch.trim() ? repository.default_branch.trim() : 'main');
    const codeownersText = resolver.fetchCodeownersText
      ? await resolver.fetchCodeownersText({ store, repository, baseRef: effectiveBaseRef, githubUrl: options.githubUrl }).catch(() => null)
      : null;
    return { changedFiles, codeownersText };
  }

  const github = new GitHub(store, repository, new Redactor(), async () => {}, options.githubUrl);
  github.purpose = 'personal_event_codeowners';
  const account = await readAccount(store, String(repository.account_id));
  const isApp = account?.type === 'github_app';
  const needFiles = existingChangedFiles.length === 0;
  const needPrBase = !baseRefHint;
  const perms: Record<string, string> = (needFiles || needPrBase)
    ? { pull_requests: 'read', contents: 'read', metadata: 'read' }
    : { contents: 'read', metadata: 'read' };

  try {
    await github.connect(false, isApp ? perms : undefined, undefined, false);

    // Security & correctness: when the webhook payload omitted base_branch (e.g. issue_comment on a PR or
    // workflow_job/check_run without pull_requests[].base_ref), resolve the PR's actual trusted base.ref from
    // GitHub rather than silently evaluating CODEOWNERS against the repository default branch.
    let trustedBaseRef = baseRefHint;
    if (!trustedBaseRef) {
      const prObj = await github.request('GET', github.path(`/pulls/${prNumber}`)).catch(() => null);
      const prBaseRef = nonEmptyString(prObj?.base?.ref);
      if (prBaseRef) trustedBaseRef = prBaseRef;
    }

    let changedFiles: string[] = [...existingChangedFiles];
    if (needFiles) {
      const seen = new Set<string>();
      const out: string[] = [];
      const push = (raw: unknown) => {
        const name = typeof raw === 'string' ? raw.trim().slice(0, 260) : '';
        if (!name || seen.has(name) || out.length >= MAX_PR_CHANGED_FILES) return;
        seen.add(name);
        out.push(name);
      };
      for (let page = 1; page <= MAX_PR_FILE_PAGES && out.length < MAX_PR_CHANGED_FILES; page++) {
        const res = await github.request('GET', github.path(`/pulls/${prNumber}/files?per_page=100&page=${page}`)).catch(() => null);
        if (!Array.isArray(res) || !res.length) break;
        for (const f of res) {
          push(f?.filename);
          push(f?.previous_filename);
        }
        if (res.length < 100) break;
      }
      changedFiles = out;
    }
    if (!changedFiles.length) {
      return { changedFiles: [], codeownersText: null };
    }

    // Security boundary: ALWAYS read CODEOWNERS from the PR's actual trusted base branch (never the PR head branch,
    // and never silently substituting repository.default_branch when the PR base branch could not be resolved).
    if (!trustedBaseRef) {
      return { changedFiles, codeownersText: null };
    }
    let codeownersText: string | null = null;
    for (const candidatePath of CODEOWNERS_CANDIDATE_PATHS) {
      const resp = await github
        .request('GET', github.path(`/contents/${candidatePath}?ref=${encodeURIComponent(trustedBaseRef)}`))
        .catch(() => null);
      if (resp && typeof resp.content === 'string') {
        codeownersText = Buffer.from(resp.content.replace(/\s+/g, ''), 'base64').toString('utf8');
        break;
      }
    }
    return { changedFiles, codeownersText };
  } catch {
    return { changedFiles: [...existingChangedFiles], codeownersText: null };
  } finally {
    if (github.token && isApp) {
      await revokeInstallationToken(options.githubUrl || 'https://api.github.com', github.token).catch(() => false);
    }
  }
}

/**
 * Per-event lazy cache shared across multiple personal rules evaluating the same event.
 * Guarantees at most one DB repository lookup, deduplicated team member lookups, and at most one lazy
 * PR changed-files + trusted base-branch CODEOWNERS fetch regardless of how many subscribers enable `codeowner_me`.
 */
export interface PersonalEventMatchContext {
  readonly event: PersonalEventInput;
  readonly prNumber: number | null;
  getRepository(): Promise<Row | null>;
  getRepoOrgLower(): Promise<string>;
  getTeamMembers(slugs: readonly string[], options?: { allowNetworkSync?: boolean }): Promise<Map<string, CachedTeamMember[]>>;
  getLazyCodeowners(): Promise<{ changedFiles: string[]; resolved: ResolvedPrCodeowners | null }>;
  getEnvelope(extraChangedFiles?: readonly string[]): CanonicalEventEnvelope;
  /** Number of lazy CODEOWNERS resolutions actually triggered on this context (useful for observability & tests). */
  readonly codeownersResolutionCount: number;
}

export function createPersonalEventMatchContext(
  store: Store,
  event: PersonalEventInput,
  options: { githubUrl?: string; codeownersResolver?: PersonalCodeownersResolver } = {},
): PersonalEventMatchContext {
  const prNumber = extractPrNumberFromEvent(event);
  let repoPromise: Promise<Row | null> | null = null;
  const teamCache = new Map<string, CachedTeamMember[]>();
  const fetchedLocalTeamSlugs = new Set<string>();
  const syncedNetworkTeamSlugs = new Set<string>();
  let codeownersPromise: Promise<{ changedFiles: string[]; resolved: ResolvedPrCodeowners | null }> | null = null;
  let codeownersCount = 0;
  let cachedBaseEnvelope: CanonicalEventEnvelope | null = null;
  let cachedEnrichedEnvelope: CanonicalEventEnvelope | null = null;
  let cachedEnrichedFilesKey = '';

  const getRepository = (): Promise<Row | null> => {
    if (!repoPromise) {
      repoPromise = (async () => {
        const fromDir = store.directory.project(event.project_id);
        if (fromDir) {
          // Directory entry may omit default_branch/account credentials needed by GitHub client; read DB row when available.
          const dbRow = await readRepository(store, event.project_id);
          return dbRow ?? (fromDir as unknown as Row);
        }
        return (await readRepository(store, event.project_id)) ?? null;
      })();
    }
    return repoPromise;
  };

  const getRepoOrgLower = async (): Promise<string> => {
    const rawFullName = nonEmptyString(event.repository)
      || nonEmptyString(event.payload.repository)
      || nonEmptyString((await getRepository())?.full_name);
    if (!rawFullName.includes('/')) return '';
    return rawFullName.split('/')[0]!.trim().toLowerCase();
  };

  const getTeamMembers = async (
    rawSlugs: readonly string[],
    opts: { allowNetworkSync?: boolean } = {},
  ): Promise<Map<string, CachedTeamMember[]>> => {
    const allowNetworkSync = opts.allowNetworkSync === true;
    const cleanSlugs = [...new Set(rawSlugs.map(s => s.trim().toLowerCase()).filter(Boolean))];
    const missingLocal = cleanSlugs.filter(s => !fetchedLocalTeamSlugs.has(s));
    if (missingLocal.length > 0) {
      const repo = await getRepository();
      const orgId = repo?.owner_id ? String(repo.owner_id) : '';
      if (orgId) {
        const loaded = await readGitHubTeamMembers(store, orgId, missingLocal);
        for (const slug of missingLocal) {
          fetchedLocalTeamSlugs.add(slug);
          teamCache.set(slug, loaded.get(slug) ?? []);
        }
      } else {
        for (const slug of missingLocal) {
          fetchedLocalTeamSlugs.add(slug);
          teamCache.set(slug, []);
        }
      }
    }

    // Strictly zero GitHub API calls unless caller explicitly opted in (codeowner_me lazy path only).
    if (allowNetworkSync) {
      const uncached = cleanSlugs.filter(
        slug => (teamCache.get(slug)?.length ?? 0) === 0 && !syncedNetworkTeamSlugs.has(slug),
      );
      if (uncached.length > 0) {
        const repo = await getRepository();
        const orgId = repo?.owner_id ? String(repo.owner_id) : '';
        if (repo && orgId) {
          const synced = await syncGitHubTeamMembersOnDemand(store, repo, uncached, { githubUrl: options.githubUrl });
          for (const slug of uncached) {
            syncedNetworkTeamSlugs.add(slug);
            const members = synced.get(slug);
            if (members && members.length > 0) teamCache.set(slug, members);
          }
        } else {
          for (const slug of uncached) syncedNetworkTeamSlugs.add(slug);
        }
      }
    }

    const out = new Map<string, CachedTeamMember[]>();
    for (const slug of cleanSlugs) {
      out.set(slug, teamCache.get(slug) ?? []);
    }
    return out;
  };

  const getLazyCodeowners = (): Promise<{ changedFiles: string[]; resolved: ResolvedPrCodeowners | null }> => {
    if (!codeownersPromise) {
      codeownersCount += 1;
      codeownersPromise = (async () => {
        if (!prNumber) return { changedFiles: [], resolved: null };
        const repo = await getRepository();
        if (!repo) return { changedFiles: [], resolved: null };
        const existingFiles = stringArrayValues(event.payload.changed_files);
        const baseRefHint = extractPrBaseBranchHint(event.payload, prNumber);

        if (options.codeownersResolver?.resolveCodeowners) {
          try {
            return await options.codeownersResolver.resolveCodeowners({
              store,
              repository: repo,
              prNumber,
              baseRef: baseRefHint || (typeof repo.default_branch === 'string' && repo.default_branch.trim() ? repo.default_branch.trim() : 'main'),
              existingChangedFiles: existingFiles,
              githubUrl: options.githubUrl,
            });
          } catch {
            return { changedFiles: existingFiles, resolved: null };
          }
        }

        const { changedFiles, codeownersText } = await fetchPrFilesAndTrustedCodeowners(
          store,
          repo,
          prNumber,
          baseRefHint,
          existingFiles,
          { githubUrl: options.githubUrl, resolver: options.codeownersResolver },
        );
        const effectiveFiles = changedFiles.length > 0
          ? changedFiles
          : (nonEmptyString(event.payload.path) ? [nonEmptyString(event.payload.path)] : []);
        if (!effectiveFiles.length || !codeownersText) {
          return { changedFiles: effectiveFiles, resolved: null };
        }
        try {
          // Lazily warm `github_team_members` cache for any same-org CODEOWNERS team rules matched by this PR.
          const repoOrg = await getRepoOrgLower();
          const matchedOwners = matchCodeownersForPaths(parseCodeowners(codeownersText), effectiveFiles).owners;
          const teamSlugs = matchedOwners
            .filter((o): o is Extract<CodeownerTarget, { kind: 'team' }> => o.kind === 'team' && (!repoOrg || o.org === repoOrg))
            .map(o => o.team_slug);
          if (teamSlugs.length > 0) {
            await getTeamMembers(teamSlugs, { allowNetworkSync: true });
          }
          const resolved = await resolveCodeownersForPullRequest(store, String(repo.id), codeownersText, effectiveFiles);
          return { changedFiles: effectiveFiles, resolved };
        } catch {
          return { changedFiles: effectiveFiles, resolved: null };
        }
      })();
    }
    return codeownersPromise;
  };

  const getEnvelope = (extraChangedFiles?: readonly string[]): CanonicalEventEnvelope => {
    const existingFiles = stringArrayValues(event.payload.changed_files);
    const shouldEnrich = Boolean(extraChangedFiles && extraChangedFiles.length > 0 && existingFiles.length === 0);
    if (shouldEnrich) {
      const key = extraChangedFiles!.join('\0');
      if (cachedEnrichedEnvelope && cachedEnrichedFilesKey === key) return cachedEnrichedEnvelope;
      cachedEnrichedFilesKey = key;
      cachedEnrichedEnvelope = fromChannelEventItem({
        project_id: event.project_id,
        repository: event.repository ?? undefined,
        event_type: event.event_type,
        dedup_key: event.dedup_key ?? `${event.event_type}:${event.project_id}`,
        created_at: event.created_at ?? Date.now(),
        payload: { ...event.payload, changed_files: [...extraChangedFiles!] },
      }, store);
      return cachedEnrichedEnvelope;
    }
    if (!cachedBaseEnvelope) {
      cachedBaseEnvelope = event.envelope ?? fromChannelEventItem({
        project_id: event.project_id,
        repository: event.repository ?? undefined,
        event_type: event.event_type,
        dedup_key: event.dedup_key ?? `${event.event_type}:${event.project_id}`,
        created_at: event.created_at ?? Date.now(),
        payload: event.payload,
      }, store);
    }
    return cachedBaseEnvelope;
  };

  return {
    event,
    prNumber,
    getRepository,
    getRepoOrgLower,
    getTeamMembers,
    getLazyCodeowners,
    getEnvelope,
    get codeownersResolutionCount() {
      return codeownersCount;
    },
  };
}

function isSelfTriggered(identity: NormalizedIdentity, event: PersonalEventInput): boolean {
  if (!identity.has_github) return false;
  const data = event.payload;
  const actorUserId = extractGitHubUserId(data.actor_user_id);
  const actorLogin = nonEmptyString(data.actor) || nonEmptyString(event.envelope?.actor);
  if (!actorUserId && !actorLogin) return false;
  return matchesGitHubIdentity(identity, { id: actorUserId, login: actorLogin || null });
}

function parseTeamMentionsForRepoOrg(teamMentions: readonly string[], repoOrgLower: string): string[] {
  if (!repoOrgLower) return [];
  const slugs: string[] = [];
  for (const raw of teamMentions) {
    const clean = raw.trim().replace(/^@/, '').toLowerCase();
    const slashIdx = clean.indexOf('/');
    if (slashIdx <= 0 || slashIdx === clean.length - 1) continue;
    const org = clean.slice(0, slashIdx);
    const slug = clean.slice(slashIdx + 1);
    if (org === repoOrgLower && slug) slugs.push(slug);
  }
  return slugs;
}

function parseRequestedTeamsForRepoOrg(requestedTeams: readonly string[], repoOrgLower: string): string[] {
  const slugs: string[] = [];
  for (const raw of requestedTeams) {
    const clean = raw.trim().replace(/^@/, '').toLowerCase();
    if (!clean) continue;
    const slashIdx = clean.indexOf('/');
    if (slashIdx > 0 && slashIdx < clean.length - 1) {
      const org = clean.slice(0, slashIdx);
      const slug = clean.slice(slashIdx + 1);
      if (repoOrgLower && org === repoOrgLower && slug) slugs.push(slug);
    } else if (slashIdx === -1) {
      slugs.push(clean);
    }
  }
  return slugs;
}

async function isMemberOfAnyTeam(
  ctx: PersonalEventMatchContext,
  identity: NormalizedIdentity,
  teamSlugs: readonly string[],
): Promise<boolean> {
  if (!teamSlugs.length || !identity.has_github) return false;
  const teamMap = await ctx.getTeamMembers(teamSlugs);
  for (const slug of teamSlugs) {
    const members = teamMap.get(slug) ?? [];
    if (members.some(m => matchesGitHubIdentity(identity, { id: m.github_user_id, login: m.github_login }))) {
      return true;
    }
  }
  return false;
}

async function checkMentionsMe(
  ctx: PersonalEventMatchContext,
  identity: NormalizedIdentity,
): Promise<boolean> {
  const data = ctx.event.payload;
  let mentions: string[];
  let teamMentions: string[];
  if (Array.isArray(data.mentions) || Array.isArray(data.team_mentions)) {
    mentions = stringArrayValues(data.mentions).map(m => m.toLowerCase());
    teamMentions = stringArrayValues(data.team_mentions).map(t => t.toLowerCase());
  } else {
    const fallback = extractMentionsFromEventData(ctx.event.event_type, data);
    mentions = fallback.mentions;
    teamMentions = fallback.team_mentions;
  }

  if (identity.github_login_lower && mentions.includes(identity.github_login_lower)) {
    return true;
  }
  if (teamMentions.length > 0) {
    const repoOrg = await ctx.getRepoOrgLower();
    const slugs = parseTeamMentionsForRepoOrg(teamMentions, repoOrg);
    if (await isMemberOfAnyTeam(ctx, identity, slugs)) {
      return true;
    }
  }
  return false;
}

function extractUserRefList(raw: unknown): GitHubUserRef[] {
  if (!Array.isArray(raw)) return [];
  const out: GitHubUserRef[] = [];
  for (const item of raw) {
    const ref = extractGitHubUserRef(item);
    if (ref) out.push(ref);
  }
  return out;
}

async function checkReviewRequestedForMe(
  ctx: PersonalEventMatchContext,
  identity: NormalizedIdentity,
): Promise<boolean> {
  const data = ctx.event.payload;
  const isIncrementalReviewRequest = ctx.event.event_type === 'pull_request.review_requested';
  const singleReviewer = extractGitHubUserRef(data.requested_reviewer);
  const singleTeam = nonEmptyString(data.requested_team);

  let reviewers: GitHubUserRef[];
  let teams: string[];
  if (isIncrementalReviewRequest && (singleReviewer || singleTeam)) {
    reviewers = singleReviewer ? [singleReviewer] : [];
    teams = singleTeam ? [singleTeam] : [];
  } else {
    reviewers = extractUserRefList(data.requested_reviewers);
    teams = stringArrayValues(data.requested_teams);
  }

  if (reviewers.some(r => matchesGitHubIdentity(identity, r))) {
    return true;
  }
  if (teams.length > 0) {
    const repoOrg = await ctx.getRepoOrgLower();
    const slugs = parseRequestedTeamsForRepoOrg(teams, repoOrg);
    if (await isMemberOfAnyTeam(ctx, identity, slugs)) {
      return true;
    }
  }
  return false;
}

function checkAssignedToMe(
  ctx: PersonalEventMatchContext,
  identity: NormalizedIdentity,
): boolean {
  const data = ctx.event.payload;
  const isIncrementalAssign = ctx.event.event_type === 'issue.assigned' || ctx.event.event_type === 'pull_request.assigned';
  const assignedUser = extractGitHubUserRef(data.assigned_user);

  if (isIncrementalAssign && assignedUser) {
    return matchesGitHubIdentity(identity, assignedUser);
  }

  const detail = extractUserRefList(data.assignees_detail);
  const targets: GitHubUserRef[] = detail.length > 0
    ? [...detail, ...(assignedUser ? [assignedUser] : [])]
    : [...extractUserRefList(data.assignees), ...(assignedUser ? [assignedUser] : [])];

  return targets.some(u => matchesGitHubIdentity(identity, u));
}

function checkAuthoredByMe(
  ctx: PersonalEventMatchContext,
  identity: NormalizedIdentity,
): boolean {
  const data = ctx.event.payload;
  const prAuthorRef = {
    id: extractGitHubUserId(data.pr_author_user_id),
    login: nonEmptyString(data.pr_author) || null,
  };
  const issueAuthorRef = {
    id: extractGitHubUserId(data.issue_author_user_id),
    login: nonEmptyString(data.issue_author) || null,
  };
  const hasExplicitObjectAuthor = Boolean(
    prAuthorRef.id || prAuthorRef.login || issueAuthorRef.id || issueAuthorRef.login,
  );

  if (hasExplicitObjectAuthor) {
    if ((prAuthorRef.id || prAuthorRef.login) && matchesGitHubIdentity(identity, prAuthorRef)) return true;
    if ((issueAuthorRef.id || issueAuthorRef.login) && matchesGitHubIdentity(identity, issueAuthorRef)) return true;
    return false;
  }

  // For comments & reviews, `author` is the commenter/reviewer, never the PR/Issue creator.
  if (COMMENT_OR_REVIEW_EVENTS.has(ctx.event.event_type)) {
    return false;
  }

  const authorRef = {
    id: extractGitHubUserId(data.author_user_id),
    login: nonEmptyString(data.author) || null,
  };
  return Boolean((authorRef.id || authorRef.login) && matchesGitHubIdentity(identity, authorRef));
}

/**
 * Shared personal event matching kernel used by Agent personal subscriptions and Feishu DM personal subscriptions.
 *
 * Semantics:
 * - Positive `personal_filters` (`mentions_me`, `review_requested_for_me`, `assigned_to_me`, `codeowner_me`,
 *   `authored_by_me`) are combined with **OR** and all matching reasons are collected into `match_reasons`.
 * - `exclude_self` defaults to `true` and suppresses events triggered by the user themselves (preferring immutable
 *   `actor_user_id` over login).
 * - `personal_filters` is combined with **AND** against `events`, generic structured `filters`, and optional
 *   QuickJS WASM `filter_script`.
 * - `codeowner_me` resolves PR changed files and trusted base-branch `CODEOWNERS` strictly on demand (zero extra
 *   GitHub API calls when disabled, non-PR, or already filtered out by `events` / `exclude_self` / `filters`).
 */
export async function evaluatePersonalEventMatch(
  store: Store,
  target: string | PersonalMatchActor,
  rule: PersonalEventMatchRule,
  event: PersonalEventInput,
  options: PersonalEventMatchOptions = {},
): Promise<PersonalEventMatchResult> {
  // 1. Event type fast check (zero cost).
  if (rule.events && rule.events.length > 0 && !rule.events.includes(event.event_type)) {
    return { matched: false, match_reasons: [], stage: 'events' };
  }

  const identity = normalizeIdentity(store, target);
  const pf = rule.personal_filters ?? {};
  const excludeSelf = pf.exclude_self !== false;

  // 2. Self-echo suppression (zero DB / API / sandbox cost).
  if (excludeSelf && isSelfTriggered(identity, event)) {
    return { matched: false, match_reasons: [], stage: 'exclude_self' };
  }

  // 3. Structured generic filters (defer path_patterns only if PR changed_files will be lazily fetched by codeowner_me).
  const existingPaths = [
    ...stringArrayValues(event.payload.changed_files),
    ...stringArrayValues(event.payload.paths),
    ...(nonEmptyString(event.payload.path) ? [nonEmptyString(event.payload.path)] : []),
  ];
  const deferPathPatterns = Boolean(
    rule.filters?.path_patterns?.length
    && existingPaths.length === 0
    && pf.codeowner_me === true
    && extractPrNumberFromEvent(event) !== null,
  );
  if (rule.filters && !matchEventFilters(rule.filters, event, { skipPathPatterns: deferPathPatterns })) {
    return { matched: false, match_reasons: [], stage: 'filters' };
  }

  const ctx = options.context ?? createPersonalEventMatchContext(store, event, {
    githubUrl: options.githubUrl,
    codeownersResolver: options.codeownersResolver,
  });

  // 4. Positive personal conditions (OR across enabled conditions; fail-closed if user has no bound GitHub identity).
  const matchReasons: PersonalMatchReason[] = [];
  let lazyChangedFiles: string[] | undefined;

  if (hasPositivePersonalFilters(pf)) {
    if (!identity.has_github) {
      return { matched: false, match_reasons: [], stage: 'personal_filters' };
    }

    if (pf.mentions_me && await checkMentionsMe(ctx, identity)) {
      matchReasons.push('mentions_me');
    }
    if (pf.review_requested_for_me && await checkReviewRequestedForMe(ctx, identity)) {
      matchReasons.push('review_requested_for_me');
    }
    if (pf.assigned_to_me && checkAssignedToMe(ctx, identity)) {
      matchReasons.push('assigned_to_me');
    }
    if (pf.authored_by_me && checkAuthoredByMe(ctx, identity)) {
      matchReasons.push('authored_by_me');
    }
    if (pf.codeowner_me && ctx.prNumber !== null) {
      const { changedFiles, resolved } = await ctx.getLazyCodeowners();
      if (changedFiles.length > 0) lazyChangedFiles = changedFiles;
      if (
        resolved
        && resolved.people.some(person =>
          matchesGitHubIdentity(identity, { id: person.github_user_id, login: person.github_login }),
        )
      ) {
        matchReasons.push('codeowner_me');
      }
    }

    if (matchReasons.length === 0) {
      return { matched: false, match_reasons: [], stage: 'personal_filters' };
    }
  }

  // Re-evaluate deferred `path_patterns` once lazy PR changed_files have been fetched.
  if (deferPathPatterns && rule.filters?.path_patterns?.length) {
    const resolvedPaths = lazyChangedFiles ?? [];
    if (
      !resolvedPaths.length
      || !resolvedPaths.some(path => rule.filters!.path_patterns!.some(pat => matchPathGlob(path, pat)))
    ) {
      return { matched: false, match_reasons: [], stage: 'filters' };
    }
  }

  // 5. Optional QuickJS WASM `filter_script` (AND with personal_filters & structured filters).
  const script = typeof rule.filter_script === 'string' && rule.filter_script.trim() ? rule.filter_script : null;
  if (script) {
    const envelope = ctx.getEnvelope(lazyChangedFiles);
    const scriptRes = await evaluateFilterScript(script, envelope, { timeoutMs: options.scriptTimeoutMs });
    if (scriptRes.decision === 'match') {
      return { matched: true, match_reasons: matchReasons, stage: 'matched', script_result: scriptRes };
    }
    if (scriptRes.decision === 'ignore') {
      return { matched: false, match_reasons: [], stage: 'script', script_result: scriptRes };
    }
    const policy = options.scriptNonMatchPolicy ?? 'fail_closed';
    if (policy === 'escalate') {
      return { matched: true, match_reasons: matchReasons, stage: 'matched', script_result: scriptRes };
    }
    return { matched: false, match_reasons: [], stage: 'script', script_result: scriptRes };
  }

  return { matched: true, match_reasons: matchReasons, stage: 'matched' };
}

export interface BatchPersonalEventRuleItem {
  id: string;
  target: string | PersonalMatchActor;
  rule: PersonalEventMatchRule;
}

/**
 * Evaluates multiple personal subscription rules against one event while sharing a single lazy
 * `PersonalEventMatchContext` (guarantees at most one PR changed-files + CODEOWNERS fetch per event).
 */
export async function matchPersonalEventRules(
  store: Store,
  items: readonly BatchPersonalEventRuleItem[],
  event: PersonalEventInput,
  options: Omit<PersonalEventMatchOptions, 'context'> = {},
): Promise<{
  results: Array<{ id: string; result: PersonalEventMatchResult }>;
  context: PersonalEventMatchContext;
}> {
  const context = createPersonalEventMatchContext(store, event, {
    githubUrl: options.githubUrl,
    codeownersResolver: options.codeownersResolver,
  });
  const results: Array<{ id: string; result: PersonalEventMatchResult }> = [];
  for (const item of items) {
    const result = await evaluatePersonalEventMatch(store, item.target, item.rule, event, {
      ...options,
      context,
    });
    results.push({ id: item.id, result });
  }
  return { results, context };
}
