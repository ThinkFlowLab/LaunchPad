import { HEX40 } from '../../github/git-push.js';
import { githubMaintainer } from '../../github/merge-policy.js';
import type { GitHub } from '../../github/client.js';
import type { Store } from '../../storage/database.js';
import type { ApprovalActor } from '../types.js';
import type { GateCheckRun } from './signals.js';

/**
 * Read-only GitHub access of the approval gate: the pull request, its changed files, its reviews and the check runs of
 * its head. Nothing here writes, and nothing here interprets policy.
 */

/** The pull request facts the gate needs. `head_sha` is the SHA every evaluation is bound to. */
export interface GatePullRequest {
  number: number;
  head_sha: string;
  base_ref: string;
  title: string;
  author_login: string | null;
  state: string;
  merged: boolean;
  draft: boolean;
  /** The number of changed files GitHub counts for the pull request; the listing can be shorter. */
  changed_files: number;
}

/** A review whose state is one the evaluator names, once its reviewer's reviews have been folded into it. */
export type GateOpinionReview = GateReview & { state: NonNullable<ApprovalActor['state']> };

export interface GateReview {
  login: string;
  user_id: string | null;
  user_type: string;
  state: string;
  /** The head the review was given on, as the review names it; null when it names none. */
  commit_id: string | null;
  /** When the review was submitted; null when GitHub gives no time. */
  submitted_at: string | null;
  /** What the reviewer wrote, empty when nothing. Untrusted content. */
  body: string;
}

/**
 * One changed file as GitHub lists it. `sha` identifies the file's blob: the blob at the head for an added or modified
 * file, the blob before the change for a removed one, and the blob at the new path for a renamed one. `patch` is null
 * when GitHub gives none, for a binary file or a diff too large to include.
 */
export interface GateChangedFile {
  filename: string;
  previous_filename: string | null;
  status: string;
  additions: number;
  deletions: number;
  sha: string | null;
  patch: string | null;
}

const PAGE_SIZE = 100;

/**
 * GitHub lists at most 3000 files of a pull request. Every listed page is read, because the platform floor is judged
 * on the complete list: a red-line file is never cut off by a page limit. The classifier input is clipped separately.
 */
export const GATE_MAX_CHANGED_FILES = 3000;
const FILE_PAGES = GATE_MAX_CHANGED_FILES / PAGE_SIZE;
const REVIEW_PAGES = 2;
const CHECK_RUN_PAGES = 5;

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const lowerSha = (value: unknown) => (typeof value === 'string' && HEX40.test(value.toLowerCase()) ? value.toLowerCase() : null);
const count = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0);
const sha = (value: unknown) => (typeof value === 'string' && /^[0-9a-f]{40}$/.test(value.toLowerCase()) ? value.toLowerCase() : null);

async function paginate<T>(github: GitHub, path: string, key: string, maxPages: number, read: (item: Record<string, unknown>) => T | null, limit = Infinity): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= maxPages && out.length < limit; page++) {
    const listed = await github.request('GET', github.path(`${path}${path.includes('?') ? '&' : '?'}per_page=${PAGE_SIZE}&page=${page}`));
    const items: unknown[] = Array.isArray(listed) ? listed : listed && typeof listed === 'object' && Array.isArray((listed as Record<string, unknown>)[key])
      ? ((listed as { [key: string]: unknown[] })[key] ?? [])
      : [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const value = read(item as Record<string, unknown>);
      if (value !== null) out.push(value);
      if (out.length >= limit) break;
    }
    if (items.length < PAGE_SIZE) break;
  }
  return out;
}

export async function fetchGatePullRequest(github: GitHub, prNumber: number): Promise<GatePullRequest | null> {
  const pr = await github.request('GET', github.path(`/pulls/${prNumber}`), undefined, true);
  if (!pr || typeof pr !== 'object') return null;
  const record = pr as Record<string, any>;
  const headSha = lowerSha(record.head?.sha);
  if (!headSha) return null;
  return {
    number: Number(record.number) || prNumber,
    head_sha: headSha,
    base_ref: text(record.base?.ref),
    title: text(record.title),
    author_login: text(record.user?.login) || null,
    state: text(record.state),
    merged: record.merged === true,
    draft: record.draft === true,
    changed_files: count(record.changed_files),
  };
}

/**
 * Every changed file GitHub lists for the pull request, oldest path first as GitHub lists them. A file without a
 * path is left out, so a listing that lost one can still be shorter than GitHub's own count.
 */
export const fetchGateChangedFiles = (github: GitHub, prNumber: number): Promise<GateChangedFile[]> =>
  paginate(github, `/pulls/${prNumber}/files`, '', FILE_PAGES, item => {
    const name = text(item.filename);
    if (!name) return null;
    return {
      filename: name,
      previous_filename: text(item.previous_filename) || null,
      status: text(item.status),
      additions: count(item.additions),
      deletions: count(item.deletions),
      sha: sha(item.sha),
      patch: typeof item.patch === 'string' ? item.patch : null,
    };
  }, GATE_MAX_CHANGED_FILES);

/** Every review of the pull request, oldest first, as GitHub keeps them. */
export const fetchGateReviews = (github: GitHub, prNumber: number): Promise<GateReview[]> =>
  paginate(github, `/pulls/${prNumber}/reviews`, '', REVIEW_PAGES, item => ({
    login: text((item.user as Record<string, unknown> | undefined)?.login),
    user_id: (() => {
      const id = (item.user as Record<string, unknown> | undefined)?.id;
      return id === undefined || id === null ? null : String(id);
    })(),
    user_type: text((item.user as Record<string, unknown> | undefined)?.type),
    state: text(item.state),
    commit_id: sha(item.commit_id),
    submitted_at: typeof item.submitted_at === 'string' ? item.submitted_at : null,
    body: typeof item.body === 'string' ? item.body : '',
  }));

/** Every check run of the head, from every app and GitHub Actions. */
export const fetchGateHeadCheckRuns = (github: GitHub, headSha: string): Promise<GateCheckRun[]> =>
  paginate(github, `/commits/${headSha}/check-runs?filter=all`, 'check_runs', CHECK_RUN_PAGES, item => ({
    name: text(item.name),
    status: text(item.status),
    conclusion: typeof item.conclusion === 'string' ? item.conclusion : null,
    started_at: typeof item.started_at === 'string' ? item.started_at : null,
    created_at: typeof item.created_at === 'string' ? item.created_at : null,
    id: Number.isSafeInteger(item.id) ? Number(item.id) : undefined,
  }));

/** The review state as the evaluator names it. The REST API answers in upper case; either case is accepted. */
export const normalizedReviewState = (state: string): NonNullable<ApprovalActor['state']> => {
  switch (state.toUpperCase()) {
    case 'APPROVED':
      return 'approved';
    case 'CHANGES_REQUESTED':
      return 'changes_requested';
    case 'DISMISSED':
      return 'dismissed';
    default:
      return 'commented';
  }
};

/**
 * One review per reviewer, in the reviewer's latest opinionated state. GitHub lists a pull request's reviews oldest
 * first and keeps every one of them, so the reviews of one reviewer are folded into one: `APPROVED`,
 * `CHANGES_REQUESTED` and `DISMISSED` each replace the reviewer's earlier opinion (an approval its author later
 * replaced, or that was dismissed, no longer counts), while `COMMENTED` leaves the earlier opinion as it is. A
 * reviewer who only commented stays a commenter. A review without an identifiable reviewer is left out.
 */
export function latestGateReviews(reviews: readonly GateReview[]): GateOpinionReview[] {
  const latest = new Map<string, GateOpinionReview>();
  for (const review of reviews) {
    const key = review.user_id ? `id:${review.user_id}` : review.login ? `login:${review.login.toLowerCase()}` : '';
    if (!key) continue;
    const state = normalizedReviewState(review.state);
    if (state === 'commented' && latest.has(key)) continue;
    latest.set(key, { ...review, state });
  }
  return [...latest.values()];
}

const MAINTAINING_PERMISSIONS = new Set(['write', 'maintain', 'admin']);

/**
 * Whether the platform's caches list the user for the repository at all: a collaborator with any role, or an owner of
 * the installation. A listed user is judged by the cache; only an unlisted one is asked of GitHub.
 */
async function knownToCache(store: Store, repositoryId: string, githubUserId: string): Promise<boolean> {
  return (await store.pg.sql`SELECT 1 FROM github_repository_collaborators WHERE repository_id = ${repositoryId} AND github_user_id = ${githubUserId} LIMIT 1`).length > 0;
}

/**
 * Maintainers are recognized through the platform's collaborator cache, the same rule the merge queue uses. A reviewer
 * the cache does not list at all is asked of GitHub directly (`GET /repos/{owner}/{repo}/collaborators/{login}/permission`,
 * with the installation token), so a maintainer who joined since the last cache sync still counts; an error or a
 * refusal from GitHub leaves the reviewer uncounted, which can only add a missing approval. A reviewer the cache lists
 * with a lower role is not asked again.
 */
export async function gateApprovalActors(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  reviews: readonly GateReview[],
  authorLogin: string | null,
  github?: GitHub,
): Promise<ApprovalActor[]> {
  const author = authorLogin ? authorLogin.toLowerCase() : null;
  const actors: ApprovalActor[] = [];
  // Asked of GitHub once per person and evaluation.
  const asked = new Map<string, boolean>();
  for (const review of latestGateReviews(reviews)) {
    const bot = review.user_type === 'Bot';
    let isMaintainer = false;
    if (!bot && review.user_id) {
      isMaintainer = await githubMaintainer(store as Store, repositoryId, review.user_id);
      if (!isMaintainer && github && review.login) {
        const key = String(review.user_id);
        if (!asked.has(key)) {
          let permitted = false;
          try {
            permitted = !await knownToCache(store as Store, repositoryId, review.user_id)
              && MAINTAINING_PERMISSIONS.has(String((await github.request('GET', github.path(`/collaborators/${encodeURIComponent(review.login)}/permission`), undefined, true))?.permission));
          } catch {
            permitted = false;
          }
          asked.set(key, permitted);
        }
        isMaintainer = asked.get(key) === true;
      }
    }
    actors.push({
      login: review.login || undefined,
      id: review.user_id ?? undefined,
      kind: bot ? 'bot' : 'human',
      is_maintainer: isMaintainer,
      is_author: !!author && review.login.toLowerCase() === author,
      state: review.state,
    });
  }
  return actors;
}
