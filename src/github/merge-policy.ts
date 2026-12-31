import type { Store, Row } from '../storage/database.js';
import { authorize, resolvePrincipalActor } from '../identity/authorization.js';

/**
 * The project's auto-merge policy (#1170): whether agents may merge pull requests on their own.
 *
 * - disallow (default): no agent merges on its own. A merge needs a maintainer's explicit request for that pull request.
 * - non_bot_only: agents may merge pull requests the bot did not open when the repository's rules allow it; the bot's own
 *   pull requests (bot_pull_requests) still need a maintainer's explicit request.
 * - allow_all: agents may merge any pull request, the bot's own included, when the repository's rules allow it.
 *
 * Merging and adding to a merge queue are one action (github_write's PUT /pulls/{n}/merge picks whichever the base branch
 * uses) under one gate: the merge tier (#1540) and this policy. Which checks, reviews or
 * labels a merge needs stays with the repository (branch protection, rulesets and the project's prompts); the platform
 * only refuses merges the policy does not allow and states the policy in every prompt that can merge.
 */
export const autoMergePolicies = ['disallow', 'non_bot_only', 'allow_all'] as const;
export type AutoMergePolicy = typeof autoMergePolicies[number];
export const isAutoMergePolicy = (value: unknown): value is AutoMergePolicy => (autoMergePolicies as readonly unknown[]).includes(value);

/** The project's policy (its `policies` row, read by the caller); a missing or unknown value is the default, disallow. */
export function autoMergePolicy(_store: Store, _repositoryId: string, policy: Row | undefined): AutoMergePolicy {
  return isAutoMergePolicy(policy?.auto_merge_policy) ? policy!.auto_merge_policy : 'disallow';
}
/**
 * The project's "allow direct branch writes" (#1540), beside the auto-merge policy and off by default: whether project roles
 * at the merge tier may write files, Git objects and refs, or POST /merges, through github_write. The bot/* branches the
 * control plane pushes for a task's pull request (push_bot_branch) are not such writes; assistants and groups never get them.
 */
export function directBranchWrites(_store: Store, _repositoryId: string, policy: Row | undefined): boolean {
  return Number(policy?.direct_branch_writes ?? 0) === 1;
}
/** Each project's full name and auto-merge policy as it is now, in `ids` order, from one PostgreSQL read. */
export async function projectMergePolicies(store: Store, ids: readonly string[]): Promise<{ full_name: string; policy: AutoMergePolicy }[]> {
  if (!ids.length) return [];
  const rows = await store.pg.sql`SELECT r.id, r.full_name, p.auto_merge_policy FROM repositories r LEFT JOIN policies p ON p.repository_id=r.id
    WHERE r.id = ANY(${[...ids]}::text[])`;
  const found = new Map(rows.map(row => [String(row.id), row]));
  return ids.map(id => ({ full_name: String(found.get(id)?.full_name ?? id), policy: autoMergePolicy(store, id, found.get(id)) }));
}
/** Whether a merge of this pull request needs a maintainer's explicit request under the policy. */
export const mergeNeedsRequest = (policy: AutoMergePolicy, botPullRequest: boolean) => policy === 'disallow' || policy === 'non_bot_only' && botPullRequest;
/**
 * Is this the bot's own pull request? Registered by the framework publisher (bot_pull_requests), or opened by the bot's
 * GitHub account some other way (github_write POST /pulls): its live author is the bot. An author that cannot be read counts
 * as the bot's, so a doubt never loosens non_bot_only.
 */
export async function isBotPullRequest(store: Store, repositoryId: string, number: number, author?: { id?: unknown } | null, botActorId?: string): Promise<boolean> {
  if (Number.isSafeInteger(number) && (await store.pg.sql`SELECT 1 FROM bot_pull_requests WHERE repository_id=${repositoryId} AND number=${number}`).length) return true;
  if (author === undefined) return false;
  const id = String(author?.id ?? '');
  return !/^[1-9]\d*$/.test(id) || !!botActorId && id === botActorId;
}

// Where a maintainer's request can come from depends on the caller: only a conversation (a management or group assistant)
// has a message of its own to pass as current_message; the Manager and tasks pass a GitHub link.
const request = (conversation: boolean) => 'a maintainer (write access or higher) explicitly asked for that pull request to be merged, '
  + (conversation ? 'in a GitHub comment or review on it, or in the message you are answering' : 'in a GitHub comment or review on it (a request made in Feishu or the management conversation is merged by the assistant there)')
  + '; pass that request as merge_request and cite it where you report the merge. An approval, "LGTM" or passing checks are not such a request';
const levels = (conversation: boolean): Record<AutoMergePolicy, string> => ({
  disallow: `The project's auto-merge policy is disallow: never merge a pull request on your own, the bot's own included. Merge one only when ${request(conversation)}.`,
  non_bot_only: `The project's auto-merge policy is non_bot_only: you may merge a pull request the bot did not open when the repository's rules allow it. A pull request the bot opened is merged only when ${request(conversation)}.`,
  allow_all: "The project's auto-merge policy is allow_all: you may merge any pull request, the bot's own included, when the repository's rules allow it.",
});
const howFor = (githubWriteRef = 'github_write') => ` Merging is ${githubWriteRef} PUT /pulls/{n}/merge: the control plane adds the pull request to the merge queue when its base branch requires one and merges it directly otherwise, refuses a merge the policy does not allow, refuses merging pull requests that modify .github/workflows/ (even under allow_all; a human maintainer must review and merge them on GitHub), and refuses one when it cannot tell whether the base branch requires a queue. `
  + 'A write that moves the default branch without a pull request (POST /merges into it, PATCH or DELETE of its ref, a file written on it) counts as merging the bot\'s own change: below allow_all it needs the same maintainer request, so prefer a pull request. '
  + 'The repository decides what a merge needs (required checks, reviews, labels and rulesets, its contributing rules and the project\'s prompts): read them and the pull request\'s current state first, and merge only what they allow.';
const how = howFor('github_write');
const short = (conversation: boolean, level: AutoMergePolicy) => levels(conversation)[level].replace("The project's auto-merge policy is " + level + ':', level + ':');
/** The merge boundary an agent that can merge in one project is told, for the project's current policy. */
export function mergeBoundary(policy: AutoMergePolicy, conversation = false): string { return levels(conversation)[policy] + how; }
/**
 * The merge boundary of an assistant that serves several repositories: each repository's policy, then what each level
 * present means. Never lists more than a few dozen repositories; the rest follow the same rule from their own policy.
 */
export function scopedMergeBoundary(
  projects: { full_name: string; policy: AutoMergePolicy }[],
  githubWriteRef = 'github_write',
): string {
  if (!projects.length) return '';
  const shown = projects.slice(0, 30), present = autoMergePolicies.filter(level => projects.some(p => p.policy === level));
  return ` Merging follows each repository's auto-merge policy (${shown.map(p => `${p.full_name}: ${p.policy}`).join('; ')}${projects.length > shown.length ? '; the others: see their project policy' : ''}). `
    + present.map(level => short(true, level)).join(' ') + howFor(githubWriteRef);
}
/** Compact per-repository auto-merge policy summary for slimmed group prompts; full merge mechanics live in the built-in skill. */
export function compactScopedMergeBoundary(projects: { full_name: string; policy: AutoMergePolicy }[]): string {
  if (!projects.length) return '';
  const shown = projects.slice(0, 30), present = autoMergePolicies.filter(level => projects.some(p => p.policy === level));
  const brief: Record<AutoMergePolicy, string> = {
    disallow: 'disallow: never merge a pull request on your own (needs maintainer explicit request; pass merge_request "current_message" when asked here).',
    non_bot_only: 'non_bot_only: non-bot PRs allowed per repo rules; bot PRs need maintainer explicit request.',
    allow_all: 'allow_all: any PR allowed per repo rules.',
  };
  return ` Merging follows each repository's auto-merge policy (${shown.map(p => `${p.full_name}: ${p.policy}`).join('; ')}${projects.length > shown.length ? '; others: check project policy' : ''}): `
    + present.map(level => brief[level]).join(' ')
    + ' Never merge .github/workflows/ PRs; pass merge_request "current_message" for a merge asked in the current message.';
}
/** The rule of an assistant with no fixed project: the policy is read per project. */
export const projectMergeBoundary = " Merging follows the project's auto-merge policy (auto_merge_policy in get_effective_config): "
  + autoMergePolicies.map(level => short(true, level)).join(' ') + how;

/**
 * Does this GitHub user have write access (write, maintain or admin) to the repository? Answered from the platform's own
 * collaborator and installation-owner caches (#1158), never from a comment's author_association.
 */
export async function githubMaintainer(store: Store, repositoryId: string, githubUserId: string): Promise<boolean> {
  return (await store.pg.sql`SELECT 1 FROM github_repository_collaborators WHERE repository_id = ${repositoryId} AND github_user_id = ${githubUserId}
      AND role IN ('write', 'maintain', 'admin')
    UNION ALL SELECT 1 FROM github_installation_owners o JOIN installation_repositories r ON r.installation_ref = o.installation_ref
      WHERE r.repository_id = ${repositoryId} AND r.present AND o.github_user_id = ${githubUserId} LIMIT 1`).length > 0;
}
/**
 * Is this platform person a maintainer of the project: a human whose live authority includes writing tasks there, which
 * repository write access (or project administration) grants?
 */
export function principalMaintainer(store: Store, principalId: string, repositoryId: string): boolean {
  if (store.directory.principal(principalId)?.kind !== 'human') return false;
  try { authorize(resolvePrincipalActor(store, principalId, null, repositoryId, 'service'), 'tasks.write', { project_id: repositoryId }); return true; }
  catch { return false; }
}
