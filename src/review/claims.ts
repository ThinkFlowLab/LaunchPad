import type { GitHub } from '../github/client.js';
import type { Store } from '../storage/database.js';
import { TaskError } from '../agent/common.js';
import { assigneesOf } from './queue.js';

/** An open pull request of someone else that GitHub links to the Issue. */
export interface LinkedPullRequest { number: number; repository?: string; title: string; author: string | null; draft: boolean; url: string; closes: boolean }
/** A comment as its author wrote it, clipped. */
export interface ClaimComment { id: string; author: string | null; association: string | null; created_at: string | null; body: string; url: string | null }
/**
 * A current assignee and who made the assignment (#1446): the actor of the latest `assigned` event for that login, null when
 * the timeline did not show it. `by_bot` marks an assignment this bot made, which is no claim; anything else, unknown included,
 * counts as a person's.
 */
export interface ClaimAssignee { login: string; assigned_by: string | null; by_bot: boolean }
/**
 * What a review and the Manager judge a claim on an Issue from (#1047). The control plane only gathers facts: who is assigned
 * and by whom, the open pull requests of other people that GitHub links to the Issue (they reference it, or merging them
 * closes it) and, for the Manager, the latest comments as their authors wrote them. Whether any of it means someone else has
 * taken the Issue on is the model's judgement; nothing here reads what a comment says. `unavailable` names a read that failed,
 * so the model knows to look for itself instead of taking an empty list as "nobody".
 */
export interface ClaimFacts { assignees: ClaimAssignee[]; pull_requests: LinkedPullRequest[]; comments?: ClaimComment[]; unavailable?: string }

const clip = (value: unknown, limit: number) => { const text = String(value ?? ''); return text.length > limit ? text.slice(0, limit) + '…' : text; };
const pullRequest = 'number title url state isDraft author{login} repository{nameWithOwner}';
// GitHub's own links between the Issue and pull requests: the ones that close it when merged (closing keywords or the
// Development sidebar) and every cross-reference from a pull request, in this repository or another one. The same request
// reads the latest assignments, oldest first, to tell who assigned each current assignee. The assignee selection leaves out
// Organization: its login needs the read:org scope, and without it GitHub rejects the whole query.
const linked = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){
  closedByPullRequestsReferences(first:20,includeClosedPrs:false){nodes{${pullRequest}}}
  timelineItems(last:50,itemTypes:[CROSS_REFERENCED_EVENT]){nodes{...on CrossReferencedEvent{willCloseTarget source{...on PullRequest{${pullRequest}}}}}}
  assigned:timelineItems(last:100,itemTypes:[ASSIGNED_EVENT]){nodes{...on AssignedEvent{actor{login} assignee{...on User{login} ...on Bot{login} ...on Mannequin{login}}}}}}}}`;
const latestComments = 10;
// A GraphQL login has no [bot] suffix; the REST one of an App has.
const login = (value: unknown) => String(value ?? '').replace(/\[bot\]$/, '').toLowerCase();

/**
 * Reads the claim facts of an open Issue with the caller's client. `comments` adds the latest comments: those already read
 * (an array), or read now (true). The bot's own pull requests and comments are left out: they are the bot's work, not a claim.
 */
export async function issueClaims(github: GitHub, store: Store, issue: any, options: { comments?: any[] | true } = {}): Promise<ClaimFacts> {
  const assigned = assigneesOf(issue), failed: string[] = [];
  // Until the timeline is read, nobody's assignment is known to be the bot's.
  const facts: ClaimFacts = { assignees: assigned.map(login => ({ login, assigned_by: null, by_bot: false })), pull_requests: [] };
  const reason = (error: unknown) => error instanceof TaskError ? error.code : 'read_failed';
  const number = Number(issue?.number), [owner, name] = github.fullName.split('/'), self = login(github.actorLogin);
  const own = new Set((await store.pg.sql`SELECT number FROM bot_pull_requests WHERE repository_id=${String(github.repository.id)}`).map(row => Number(row.number)));
  try {
    const data = await github.graphql(linked, { owner, name, number });
    const found = new Map<string, LinkedPullRequest>(), node = data?.repository?.issue;
    // The latest assignment of a login decides: someone the bot assigned who then assigned themselves again is a person's.
    const assigner = new Map<string, string>();
    for (const event of node?.assigned?.nodes ?? []) if (event?.assignee?.login && event.actor?.login) assigner.set(login(event.assignee.login), String(event.actor.login));
    facts.assignees = facts.assignees.map(a => {
      const by = assigner.get(login(a.login)) ?? null;
      return { login: a.login, assigned_by: by, by_bot: !!by && !!self && login(by) === self };
    });
    const add = (pr: any, closes: boolean) => {
      if (!pr?.url || pr.state !== 'OPEN') return;
      const repository = String(pr.repository?.nameWithOwner ?? ''), here = repository.toLowerCase() === github.fullName.toLowerCase();
      if (here && own.has(Number(pr.number)) || self && login(pr.author?.login) === self) return;
      const known = found.get(pr.url);
      found.set(pr.url, { number: Number(pr.number), ...(here ? {} : { repository }), title: clip(pr.title, 200), author: pr.author?.login ?? null,
        draft: pr.isDraft === true, url: String(pr.url), closes: closes || !!known?.closes });
    };
    for (const pr of node?.closedByPullRequestsReferences?.nodes ?? []) add(pr, true);
    for (const event of node?.timelineItems?.nodes ?? []) add(event?.source, event?.willCloseTarget === true);
    facts.pull_requests = [...found.values()];
  } catch (error) { failed.push('pull_requests: ' + reason(error), ...(assigned.length ? ['assigned_by: ' + reason(error)] : [])); }
  if (options.comments) {
    try {
      const all = Array.isArray(options.comments) ? options.comments : await github.pages(github.path(`/issues/${number}/comments`));
      facts.comments = all.filter((c: any) => !(self && login(c?.user?.login) === self) && !String(c?.body ?? '').includes('<!-- dept-bot'))
        .slice(-latestComments).map((c: any) => ({ id: String(c.id ?? ''), author: c.user?.login ?? null, association: c.author_association ?? null,
          created_at: c.created_at ?? null, body: clip(c.body, 1500), url: c.html_url ?? null }));
    } catch (error) { failed.push('comments: ' + reason(error)); }
  }
  return failed.length ? { ...facts, unavailable: failed.join('; ') } : facts;
}
