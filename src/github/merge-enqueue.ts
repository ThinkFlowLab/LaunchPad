import type { GitHub } from './client.js';
import { mergeQueue } from './merge-queue.js';
import { isWorkflowPath } from './workflow-changes.js';

/**
 * The steps every path of the platform shares before it puts a pull request into its base branch's merge queue:
 * `github_write` (a merge an agent or a person asked for) and the approval gate (an automatic enqueue). Extracted from
 * `github_write`, which calls them in the same order as before; a caller that changes one of these steps changes it
 * for every path.
 */

/** The complete file list of a pull request; null when GitHub did not answer the whole list. */
export async function pullRequestChangedFiles(reader: GitHub, number: number): Promise<any[] | null> {
  return reader.pages(reader.path(`/pulls/${number}/files`)).catch(() => null);
}

/** The workflow files a pull request touches, renamed files included, sorted and without duplicates. */
export function touchedWorkflowFiles(prFiles: readonly any[]): string[] {
  return [...new Set(prFiles.flatMap((f: any) =>
    [f?.filename, f?.previous_filename].filter(isWorkflowPath).map(String),
  ))].sort();
}

/** Whether the pull request's base branch requires a merge queue; `unknown` when the token could not tell. */
export async function baseMergeQueueState(reader: GitHub, base: string) {
  return mergeQueue({
    get: path => reader.request('GET', path, undefined, true),
    graphql: async (query, variables) => ({ data: await reader.graphql(query, variables) }),
  }, reader.fullName, base);
}

/** Whether GitHub lists the pull request in its base branch's merge queue. Unreadable counts as not queued. */
export async function pullRequestInMergeQueue(github: GitHub, prNumber: number): Promise<boolean> {
  try {
    const [owner, name] = github.fullName.split('/');
    const value = await github.graphql('query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){mergeQueueEntry{id state position}}}}', { owner, name, number: prNumber });
    return !!value?.repository?.pullRequest?.mergeQueueEntry;
  } catch {
    return false;
  }
}

export interface MergeQueueEntrySummary {
  id: string | null;
  position: number | null;
  state: string | null;
}

/**
 * Puts a pull request into its base branch's merge queue, pinned to `head`: GitHub refuses when the pull request has
 * moved on. The queue's own settings choose the merge method.
 */
export async function enqueuePullRequest(github: GitHub, pullRequestNodeId: string, head: string): Promise<MergeQueueEntrySummary> {
  const value = await github.graphql('mutation($id:ID!,$head:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head}){mergeQueueEntry{id position state}}}',
    { id: pullRequestNodeId, head });
  const queued = value?.enqueuePullRequest?.mergeQueueEntry;
  return { id: queued?.id ?? null, position: queued?.position ?? null, state: queued?.state ?? null };
}
