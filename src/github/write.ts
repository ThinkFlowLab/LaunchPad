import { readPolicy } from '../projects/repo/configuration.js';
import type { Store, Row } from '../storage/database.js';
import { GitHub } from './client.js';
import { registeredRedactor, publicText } from '../core/redaction.js';
import { Redactor, stop, TaskError } from '../agent/common.js';
import { digest } from '../core/security.js';
import { ceilingTitles, covers, projectCeiling, type WriteTier } from '../projects/ceiling.js';
import { autoMergePolicy, directBranchWrites, githubMaintainer, isBotPullRequest, mergeBoundary, mergeNeedsRequest, principalMaintainer, type AutoMergePolicy } from './merge-policy.js';
import { baseMergeQueueState, enqueuePullRequest, pullRequestChangedFiles, touchedWorkflowFiles } from './merge-enqueue.js';
import { approvalGateMergeDecision } from '../approval/gate/enqueue.js';
import { hostedMediaUrl } from './hosted-pr-media.js';
import { assistantCommentMediaSchema, commentMediaSchema, planMarkdownMedia, publishHostedMedia, type MediaPlanMode, type StoredMedia } from './pull-request-media.js';
import { formatWorkflowPaths } from './workflow-changes.js';
import { syncBotPullRequestAfterWrite, type BotPrWriteSyncResult } from './bot-pr-write-sync.js';
import { publishBotPrCodeReviewCheckRunIfVerified } from '../review/check-run.js';
import { insertTaskLog } from '../storage/payloads.js';
import { recordBotWorkflowDispatch } from '../tasks/workflow-dispatch.js';
import { claimWrite, confirmWrite, finishUnconfirmedWrite, priorWriteClaim, recordWrite } from './write-repo.js';

export { writesForScope as earlierWrites } from './write-repo.js';

/**
 * github_write: one GitHub write tool for every agent, shaped like the GitHub REST API (#381).
 *
 * An agent names a repository-relative REST route (`POST /issues/12/comments`) and its JSON body, plus a key. Each route has
 * a tier of the write ladder (#1540, see ceiling.ts): the project's capability ceiling and the caller's own tier (its role,
 * its group's binding, the management assistant) must both reach it, checked before anything is sent and again right before
 * sending. The control plane then maps the route to the minimal fine-grained GitHub permissions it needs (Issues, Pull
 * requests, Contents, Actions—with read/write levels per resource, e.g. contents: read for POST /pulls and retargeting
 * PATCH /pulls/{n} on private repositories, contents: write for update-branch and merge, never Workflows), mints a token
 * with exactly those permissions for this one call, verifies the minted scope before sending, revokes the token and returns
 * the useful part of GitHub's answer. The agent never holds a token that can write.
 *
 * - Assistants and groups never open or retarget pull requests, update their branches, dismiss reviews or write branches
 *   directly (projectOnly routes): code changes reach a repository only through a project task. Merging stays theirs on a
 *   maintainer's request.
 * - Direct branch writes (files, Git objects, refs, POST /merges) also need the project's "allow direct branch writes"
 *   (off by default). The bot/* branches the control plane pushes for a task's pull request are not such writes.
 *
 * - Text meant for people (title and body of Issues, comments, PRs and reviews) gets the public-text redaction and is
 *   sent as written, mentions included. The same credential allowlist applies to other strings.
 * - The key makes a retried call return the earlier result instead of writing twice: within one scope (a task, a dispatched
 *   event, a group or management turn) a key that already reached GitHub is answered from the ledger.
 * - Every call is recorded in github_writes (who, repository, method, path, a request digest, GitHub's status and URL) and in
 *   the project audit.
 * - Starting a workflow (#1072) always asks GitHub for the run it created (return_run_details), so the agent and the ledger
 *   hold the run's id and link. Whether the workflow declares workflow_dispatch, whether the ref is right and whether a run is
 *   already going are GitHub's and the agent's to judge: GitHub refuses what it cannot run (for example 422).
 * - Merging a pull request (#1170) needs the merge tier and the project's auto-merge policy (see merge-policy.ts): where the
 *   policy needs a maintainer's request, the call names it (merge_request) and the control plane checks who made it. The
 *   same call enqueues when the base branch requires a merge queue.
 */

export type WriteResource = 'issues' | 'pull_requests' | 'contents' | 'actions';
export type WritePermissionLevel = 'read' | 'write';
export type WritePermissions = Partial<Record<WriteResource, WritePermissionLevel>>;
/** The kind of write a route is (new Issues, replies, labels), for callers that decide some routes on their own. */
export type WriteOperation = 'create' | 'reply' | 'labels';
export const writeMethods = ['POST', 'PATCH', 'PUT', 'DELETE'] as const;
/** One route as a caller's own decision sees it, after an Issue-or-PR number was resolved to its object's kind. */
export interface WriteCheck { resource: WriteResource; operation?: WriteOperation; needed: WriteTier; method: string; path: string }
/** Who asked for a write: kept in the ledger and the audit. */
// principal_id: the person who asked (management assistant); grantor_id: the person whose authority a group binding uses.
export interface WriteActor {
  kind: 'task' | 'manager' | 'service' | 'management' | 'script';
  role?: string | null;
  task_id?: string | null;
  event_id?: string | null;
  trigger_id?: string | null;
  script_revision?: number | null;
  service_role_id?: string | null;
  conversation_id?: string | null;
  source_message?: string | null;
  principal_id?: string | null;
  grantor_id?: string | null;
}
export interface WriteContext {
  store: Store; repository: Row; redactor: Redactor; guard: () => Promise<void>; apiUrl?: string;
  /** Keys are unique within a scope: a task, a dispatched event, a group or management turn. */
  scope: string; actor: WriteActor;
  /**
   * The caller's live tier before the project's ceiling: the lowest of its role, its group's binding and the sources of its
   * task. A route is allowed when it covers the route's tier; read before and right before sending.
   */
  tier: () => WriteTier | Promise<WriteTier>;
  /**
   * Optional: decides a route instead of tier(), for a caller whose grant differs on some routes (a task's own bot pull
   * request, a scheduled check's Issue flag). The ceiling and the route's own gates still apply.
   */
  allowed?: (check: WriteCheck) => boolean | Promise<boolean>;
  /**
   * The person who sent the message this turn answers (a management or group conversation), as the caller verified it: a
   * platform principal, or null when the sender is not linked to one. Absent where no person's message drives the call.
   */
  speaker?: () => string | null;
  /** Optional media collector (for attaching screenshots/recordings to comments, issues, PRs and reviews). */
  collectMedia?: (paths: string[]) => Promise<StoredMedia[] | undefined>;
  /** Caller media path policy; only service/management assistants may enable 'assistant' mode. */
  mediaMode?: MediaPlanMode;
  /** Optional session base directory for resolving relative assistant media paths (e.g. /workspace/sessions/<hash>). */
  mediaBaseDir?: string;
}

// One route: `shared` routes act on an Issue or a pull request by number (GitHub keeps both under /issues), `comment` routes on
// an Issue or PR conversation comment by id. human: which body fields people read and therefore get the public-text redaction.
// base64: whether body.content is base64 file content always (contents) or only with encoding base64 (blobs).
// dispatch: a workflow_dispatch, whose body always asks GitHub to return the run it started.
// merge: merging a pull request, gated by the project's auto-merge policy and adapted to the base branch's merge queue.
// move: a write that can move a branch without a pull request (a file written on it, its ref, a merge into it); on the
// default branch it is gated like merging the bot's own change (#1170).
// tier: the ladder tier the route needs (#1540); a function where the body decides (a pull request's base).
// projectOnly: never offered to assistants and groups, whose code changes go through project tasks.
// direct: a direct branch write, which also needs the project's "allow direct branch writes".
type RouteTier = WriteTier | ((body: Record<string, unknown>) => WriteTier);
type RouteTokenPermissions = WritePermissions | ((body: Record<string, unknown>) => WritePermissions);
interface Route { methods: string[]; pattern: RegExp; resource: WriteResource | 'shared' | 'comment'; tier: RouteTier; operation?: WriteOperation; human?: 'text' | 'review'; base64?: 'always' | 'encoding'; dispatch?: boolean; merge?: boolean; move?: 'contents' | 'ref' | 'merges'; projectOnly?: boolean | ((body: Record<string, unknown>) => boolean); direct?: boolean; tokenPermissions?: RouteTokenPermissions }
const n = '([1-9]\\d{0,9})', segment = '[^/]+';
const route = (methods: string, path: string, resource: Route['resource'], tier: RouteTier, extra: Partial<Route> = {}): Route =>
  ({ methods: methods.split('|'), pattern: new RegExp('^' + path + '$'), resource, tier, ...extra });
// Changing a pull request's base retargets the code it would merge; its title, body and state are an Issue-level edit,
// like PATCH /issues/{n} on the same pull request.
const retargets = (body: Record<string, unknown>) => Object.hasOwn(body, 'base');
const branchWrite = { projectOnly: true, direct: true } as const;
const routes: Route[] = [
  // Issues (and, by number, pull requests: GitHub serves both under /issues).
  route('POST', '/issues', 'issues', 'issue', { operation: 'create', human: 'text' }),
  route('PATCH', `/issues/${n}`, 'shared', 'issue', { human: 'text' }),
  route('POST', `/issues/${n}/comments`, 'shared', 'comment', { operation: 'reply', human: 'text' }),
  route('PATCH', `/issues/comments/${n}`, 'comment', 'comment', { operation: 'reply', human: 'text' }),
  route('DELETE', `/issues/comments/${n}`, 'comment', 'comment', { operation: 'reply' }),
  route('POST|PUT|DELETE', `/issues/${n}/labels`, 'shared', 'issue', { operation: 'labels' }),
  route('DELETE', `/issues/${n}/labels/${segment}`, 'shared', 'issue', { operation: 'labels' }),
  route('POST|DELETE', `/issues/${n}/assignees`, 'shared', 'issue'),
  route('PUT|DELETE', `/issues/${n}/lock`, 'shared', 'issue'),
  route('POST', '/labels', 'issues', 'issue'), route('PATCH|DELETE', `/labels/${segment}`, 'issues', 'issue'),
  route('POST', '/milestones', 'issues', 'issue'), route('PATCH|DELETE', `/milestones/${n}`, 'issues', 'issue'),
  // Pull requests. Private repositories require contents: read to validate head/base refs on POST /pulls (without it GitHub
  // returns 422 "not all refs are readable"); retargeting PATCH /pulls/{n} with base takes the same minimal contents: read,
  // while updating a PR branch merges base into head and requires contents: write.
  route('POST', '/pulls', 'pull_requests', 'develop', { operation: 'create', human: 'text', projectOnly: true, tokenPermissions: { pull_requests: 'write', contents: 'read' } }),
  route('PATCH', `/pulls/${n}`, 'pull_requests', body => retargets(body) ? 'develop' : 'issue', { human: 'text', projectOnly: retargets, tokenPermissions: body => retargets(body) ? { pull_requests: 'write', contents: 'read' } : { pull_requests: 'write' } }),
  route('POST', `/pulls/${n}/reviews`, 'pull_requests', 'comment', { operation: 'reply', human: 'review' }),
  route('PUT', `/pulls/${n}/reviews/${n}`, 'pull_requests', 'comment', { operation: 'reply', human: 'text' }),
  route('POST', `/pulls/${n}/reviews/${n}/events`, 'pull_requests', 'comment', { operation: 'reply', human: 'text' }),
  route('PUT', `/pulls/${n}/reviews/${n}/dismissals`, 'pull_requests', 'develop', { projectOnly: true }),
  route('POST', `/pulls/${n}/comments`, 'pull_requests', 'comment', { operation: 'reply', human: 'text' }),
  route('POST', `/pulls/${n}/comments/${n}/replies`, 'pull_requests', 'comment', { operation: 'reply', human: 'text' }),
  route('PATCH', `/pulls/comments/${n}`, 'pull_requests', 'comment', { operation: 'reply', human: 'text' }),
  route('DELETE', `/pulls/comments/${n}`, 'pull_requests', 'comment', { operation: 'reply' }),
  route('POST|DELETE', `/pulls/${n}/requested_reviewers`, 'pull_requests', 'issue'),
  route('PUT', `/pulls/${n}/update-branch`, 'pull_requests', 'develop', { projectOnly: true, tokenPermissions: { pull_requests: 'write', contents: 'write' } }),
  // Contents: files, Git objects and refs, merges. Merging a pull request is a Contents write on GitHub; its token also
  // takes Pull requests write, which its merge queue needs (#1170).
  route('PUT', '/contents/.+', 'contents', 'merge', { base64: 'always', move: 'contents', ...branchWrite }), route('DELETE', '/contents/.+', 'contents', 'merge', { move: 'contents', ...branchWrite }),
  route('POST', '/git/blobs', 'contents', 'merge', { base64: 'encoding', ...branchWrite }), route('POST', '/git/(?:trees|commits|tags|refs)', 'contents', 'merge', branchWrite),
  route('PATCH|DELETE', '/git/refs/.+', 'contents', 'merge', { move: 'ref', ...branchWrite }),
  route('PUT', `/pulls/${n}/merge`, 'contents', 'merge', { merge: true, tokenPermissions: { contents: 'write', pull_requests: 'write' } }), route('POST', '/merges', 'contents', 'merge', { move: 'merges', ...branchWrite }),
  // Actions: start a workflow by its file name or id (#1072), or rerun/cancel workflow runs and jobs (#1168). A rerun
  // repeats what already ran; starting or cancelling one changes what runs.
  route('POST', `/actions/workflows/${segment}/dispatches`, 'actions', 'develop', { dispatch: true }),
  route('POST', `/actions/runs/${n}/rerun`, 'actions', 'issue'),
  route('POST', `/actions/runs/${n}/rerun-failed-jobs`, 'actions', 'issue'),
  route('POST', `/actions/runs/${n}/rerun-pending-jobs`, 'actions', 'issue'),
  route('POST', `/actions/runs/${n}/cancel`, 'actions', 'develop'),
  route('POST', `/actions/runs/${n}/force-cancel`, 'actions', 'develop'),
  route('POST', `/actions/jobs/${n}/rerun`, 'actions', 'issue'),
];
const MARK_PR_READY_MUTATION = 'mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{number isDraft state createdAt updatedAt headRefOid}}}';
const CONVERT_PR_DRAFT_MUTATION = 'mutation($id:ID!){convertPullRequestToDraft(input:{pullRequestId:$id}){pullRequest{number isDraft state createdAt updatedAt headRefOid}}}';
const stripDraftField = (body: unknown): Record<string, unknown> => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  const { draft: _draft, ...rest } = body as Record<string, unknown>;
  return rest;
};
const bodyOf = (body: unknown): Record<string, unknown> => body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
/** The tier a write needs, with its body. */
export const routeTier = (entry: Route, body: unknown): WriteTier => typeof entry.tier === 'function' ? entry.tier(bodyOf(body)) : entry.tier;
/** Whether a write is one assistants and groups are never offered. */
export const projectOnlyRoute = (entry: Route, body: unknown): boolean => typeof entry.projectOnly === 'function' ? entry.projectOnly(bodyOf(body)) : !!entry.projectOnly;
/** The minimal GitHub installation token permissions a route needs (excluding implicit metadata: 'read'). */
export const routeTokenPermissions = (entry: Route, body: unknown, resolvedResource?: WriteResource): WritePermissions => {
  if (entry.tokenPermissions) {
    return typeof entry.tokenPermissions === 'function' ? entry.tokenPermissions(bodyOf(body)) : { ...entry.tokenPermissions };
  }
  const resource = resolvedResource ?? (entry.resource === 'shared' || entry.resource === 'comment' ? undefined : entry.resource);
  return resource ? { [resource]: 'write' } : {};
};
/** Verifies GitHub minted an installation token matching the requested permissions exactly (allowing metadata: 'read'). */
export function writeTokenScopeValid(granted: Record<string, string>, wanted: WritePermissions): boolean {
  const expected = Object.entries(wanted).filter(
    (entry): entry is [WriteResource, WritePermissionLevel] => entry[1] === 'read' || entry[1] === 'write',
  );
  if (!expected.length) return false;
  const expectedMap = new Map<string, WritePermissionLevel>(expected);
  for (const [name, level] of Object.entries(granted)) {
    if (name === 'metadata') {
      if (level !== 'read') return false;
      continue;
    }
    if (expectedMap.get(name) !== level) return false;
  }
  for (const [name, level] of expectedMap) {
    if (granted[name] !== level) return false;
  }
  return true;
}

const fn = (name: string, description: string, properties: any, required: string[]) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } });
const taskMediaGuidance = 'By default, attach workspace screenshots or recordings via platform-hosted media: pass the top-level media array parameter (sibling to body, never body.media) with repository-relative paths and reference them in body.body with ![Screenshot](workspace:path) or [Recording](workspace:path), for example {"method":"POST","path":"/issues/12/comments","key":"...","body":{"body":"![Screenshot](workspace:.tmp/shot.png)"},"media":[".tmp/shot.png"]}. If a maintainer explicitly requests storing media elsewhere (such as inside the repository or another location), follow their request; if reviewers disagree, weigh repository conventions and explain clearly.';
const assistantMediaGuidance = 'By default, attach screenshots or recordings via platform-hosted media: pass the top-level media array parameter (sibling to repository and body, never body.media) with authorized Feishu attachments ("resource:<resource_id>") and/or assistant computer files ("workspace:<path>" under /workspace, /tmp or ~/) and reference them in body.body with ![Screenshot](resource:<id>) / ![Screenshot](workspace:<path>) for images (PNG/JPEG/GIF/WebP, up to 5 MiB) or [Recording](resource:<id>) / [Recording](workspace:<path>) for videos (MP4/WebM, up to 20 MiB; 30 MiB total, up to 8 files), for example {"repository":"owner/repo","method":"POST","path":"/issues/12/comments","key":"...","body":{"body":"![Screenshot](resource:<id>)"},"media":["resource:<id>"]}. If a maintainer explicitly requests another storage location, follow their request.';
const ownBodyMaintenanceGuidance = 'For any PR or Issue created by the bot itself, always keep its body updated to the latest complete state (current goal/approach, conclusions, verification evidence, latest screenshots/media, and status) via PATCH /pulls/{n} or PATCH /issues/{n} whenever progress brings meaningful changes worth preserving, preserving any existing Issue-linking line (Closes #<N> / Fixes #<N> / Refs #<N>) on bot PRs, while using comments below for stage updates and discussion replies. Never edit another author\'s Issue or PR body unless its author or a maintainer explicitly asks in that GitHub thread.';
const prIssueLinkGuidance = ' When opening a bot PR via POST /pulls for a target Issue #N, explicitly include Closes #<N> / Fixes #<N> in body when resolving it (or Refs #<N> for partial work that should not auto-close it)—the control plane does not auto-append closing keywords.';
const unpushedShaGuidance = ' Never cite unpushed local commit SHAs in PR bodies, comments, captions, or links; push via push_bot_branch first and cite only the confirmed remote SHA.';
/** The route tiers (#1540), the same for every holder; whose tier counts is said by the holder's variant. */
const routeTierGuidance = 'Each route needs a tier: comment for comments, reviews and review comments; issue for new Issues, title/body/state edits of Issues and pull requests, labels, assignees, milestones, locks, requested reviewers and Actions reruns; develop for opening a pull request, changing its base, updating its branch, dismissing reviews, and starting or cancelling workflows; merge for merging and for direct branch writes (files, Git objects, refs, POST /merges), which the project must also allow (they are off by default). ';
const assistantLimit = 'You never open pull requests, change their base, update their branches, dismiss reviews or write files, Git objects or refs yourself, even where the project allows direct branch writes: code changes go to the repository\'s project team as a task, which pushes a bot branch and opens the pull request. ';
type Holder = 'role' | 'task' | 'assistant';
const allowedBy: Record<Holder, string> = {
  role: 'Allowed only where both your role\'s GitHub write tier and the project\'s capability ceiling reach the route\'s tier; other repositories, other routes and changes to .github/workflows/ are refused. ',
  task: 'Offered because this task was granted GitHub writes, pull_request delivery or the review write; without full github write, calls may change the assignees of this task\'s own Issue or pull request (POST or DELETE /issues/{n}/assignees), and with pull_request also run this task\'s own bot pull request lifecycle (POST /pulls from this task\'s pushed bot branch, PATCH /pulls/{n}, and comments/labels/assignees on that bot PR—never merge or edits to other PRs/Issues). With full github write, each call is allowed where the tiers of the task\'s source and executing role and the project\'s capability ceiling all reach the route\'s tier; other repositories, other routes and changes to .github/workflows/ are refused. ',
  assistant: 'Allowed only where your tier (the group\'s or yours) and the repository\'s capability ceiling both reach the route\'s tier; other repositories, other routes and changes to .github/workflows/ are refused. ',
};
const writeDescription = (repoNote: string, mediaGuidance: string, holder: Holder) =>
  `Write to GitHub through the control plane, exactly like the GitHub REST API: method and a path relative to the repository ${repoNote}, with the REST JSON body. `
  + (holder === 'assistant'
    ? 'Examples: POST /issues {title, body}; POST /issues/12/comments {body}; POST /issues/12/labels {labels}; PATCH /issues/12 {state}; PATCH /pulls/7 {title?, body?, state?, draft?}; POST /pulls/7/reviews {event, body, comments}; PUT /pulls/7/merge; '
    : 'Examples: POST /issues {title, body}; POST /issues/12/comments {body}; POST /issues/12/labels {labels}; PATCH /issues/12 {state}; POST /pulls {title, head, base, body, draft?}; PATCH /pulls/7 {title?, body?, state?, base?, draft?}; '
      + 'POST /pulls/7/reviews {event, body, comments}; PUT /pulls/7/merge; PUT /contents/docs/a.md {message, content (base64), sha?, branch?}; POST /git/refs {ref, sha}; ')
  + 'POST /actions/workflows/nightly.yml/dispatches {ref, inputs?} starts a workflow that declares workflow_dispatch and returns its workflow_run_id and html_url (read its runs first: do not start one that is already queued or running unless asked); '
  + 'POST /actions/runs/99/rerun, POST /actions/runs/99/rerun-failed-jobs, POST /actions/runs/99/rerun-pending-jobs, POST /actions/runs/99/cancel, POST /actions/runs/99/force-cancel, or POST /actions/jobs/88/rerun manage Actions runs and jobs. '
  + 'PUT /pulls/7/merge {sha?, merge_method?} merges the pull request, or adds it to the merge queue when its base branch requires one (the answer says queued); it needs the merge tier and is allowed only as the project\'s auto-merge policy says (your instructions state it). '
  + (holder === 'assistant' ? '' : 'Writes that move the default branch without a pull request follow the same policy. ')
  // #1446: assigning is ordinary Issue write; when to use it is the rule below, not a separate permission. Any instruction
  // the agent follows may carry the rule; no kind of task or source is singled out.
  + 'POST or DELETE /issues/12/assignees {assignees} adds or removes assignees of an Issue or pull request: set or change them when a person asks for it (in the Issue or pull request body, a comment or a conversation), or when an instruction you follow (a role or Manager prompt, project instructions, a platform or repository skill, repository docs) gives a rule that determines the assignee, and cite that request or rule; otherwise leave assignees as they are. '
  + routeTierGuidance + (holder === 'assistant' ? assistantLimit : '') + allowedBy[holder]
  + `Text is sent as written: an @mention notifies that person, so mention someone only when the task asks for it; secrets are removed. ${mediaGuidance} ${ownBodyMaintenanceGuidance}${holder === 'assistant' ? '' : prIssueLinkGuidance + unpushedShaGuidance} key: a short stable name for this write (for example "triage-comment"); calling again with the same key returns the earlier result instead of writing twice, so keep it when retrying and use a new key for a different write. `
  + 'Use github_read to check state before writing; write only what your task needs.';
const description = writeDescription('(/repos/{owner}/{repo} is implied)', taskMediaGuidance, 'role');
const githubWriteMediaSchema = {
  ...commentMediaSchema,
  description: `${commentMediaSchema.description} For github_write, always place media at the top level alongside method, path, key, and body (never body.media), for example {"method":"POST","path":"/issues/12/comments","key":"...","body":{"body":"![Screenshot](workspace:.tmp/shot.png)"},"media":[".tmp/shot.png"]}.`,
};
const properties = { method: { type: 'string', enum: [...writeMethods] }, path: { type: 'string', description: 'Repository-relative REST path, such as /issues/12/comments. No query string.' },
  body: { type: 'object', description: 'The raw GitHub REST API JSON request body for this route (for example {"body":"..."} for a comment or {"title":"...","body":"..."} for an Issue). Omit when the route takes none. Never place top-level github_write parameters such as media, key, or merge_request inside body.' }, key: { type: 'string', maxLength: 120 },
  media: githubWriteMediaSchema,
  merge_request: { type: 'string', maxLength: 500, description: 'Only with PUT /pulls/{n}/merge or a write that moves the default branch, when the auto-merge policy needs a maintainer\'s explicit request for it: the link to their comment, review or review comment on this pull request (for a default-branch write, on the Issue or pull request where they asked), or "current_message" when the message you are answering in a Feishu or management conversation asks for it. The control plane checks that the person has write access to the repository.' } };
/** What an agent is told about github_write in one project; it applies only where the tool is among its tools. */
export const githubWriteInstructions = (policy: AutoMergePolicy) => ' If github_write is among your tools, your role may write to this repository on GitHub through the control plane, shaped like the GitHub REST API. Use it only for what this task and its prompt ask for (for example opening/updating a bot PR after push_bot_branch, a comment, a label or a follow-up Issue; an assignee on a person\'s request or a rule in an instruction you follow that determines it), read the current state with github_read first, keep one stable key per intended write and never use it to approve a pull request unless the task explicitly asks for that. For any PR or Issue created by the bot itself, always keep its body updated to the latest complete state via PATCH whenever progress brings meaningful changes worth preserving (preserving any existing Closes #<N> / Fixes #<N> / Refs #<N> Issue-linking line on PATCH /pulls/{n}, and explicitly including Closes #<N> / Fixes #<N> or Refs #<N> when opening a PR via POST /pulls for Issue #N since the control plane does not auto-append closing keywords), while using comments for stage updates and replies; never edit another author\'s body without an explicit request from its author or a maintainer in that GitHub thread. Never cite unpushed local commit SHAs; push via push_bot_branch first and cite only the confirmed remote SHA. Never push to another author\'s branch or to the default branch unless a person explicitly asked for that push (in a GitHub comment, in Feishu or in the task they created); then cite that request where you report the write. '
  + mergeBoundary(policy) + ' Your task\'s own result is still delivered by its finishing tool.';
/** The tool of task entries and the Manager: the repository is the one of the task or event. */
export const githubWriteTool = fn('github_write', description, properties, ['method', 'path', 'key']);
/**
 * github_write with the project's merge boundary in its own description (#1170). Role runs replace the entry's system
 * prompt with the role's, so the boundary travels with the tool to every holder.
 */
export const withMergePolicy = <T extends { function: { name: string; description: string } }>(tools: T[], policy: AutoMergePolicy): T[] =>
  tools.map(tool => tool.function.name === 'github_write' ? { ...tool, function: { ...tool.function, description: tool.function.description + ' ' + mergeBoundary(policy) } } : tool);
/** github_write as a generic task's delivery tool (#814): the task's grant and its source govern it, not the executing role. */
export const grantedGithubWriteTool = fn('github_write', writeDescription('(/repos/{owner}/{repo} is implied)', taskMediaGuidance, 'task'), properties, ['method', 'path', 'key']);
/** The tool of assistants that serve several repositories: the repository is chosen per call and checked against their scope. */
export const scopedGithubWriteTool = fn('github_write', writeDescription('of the selected repository', assistantMediaGuidance, 'assistant')
  + ' The repository argument selects one repository you may use; any other is refused.',
  { repository: { type: 'string', description: 'Repository full name (owner/name).' }, ...properties, media: assistantCommentMediaSchema }, ['repository', 'method', 'path', 'key']);

/** A repository-relative REST path without a query, traversal or encoded separators; null when it is not one. */
export function writePath(path: unknown): string | null {
  if (typeof path !== 'string' || path.length > 1024 || !path.startsWith('/') || path.startsWith('//') || /[?#\\\s\u0000-\u001f]/.test(path)) return null;
  try {
    if (new URL(path, 'https://repository.invalid').pathname !== path) return null;
    for (const part of path.slice(1).split('/')) {
      let decoded = part;
      for (;;) {
        if (!decoded || decoded === '.' || decoded === '..' || /[\\/\u0000-\u001f]/.test(decoded)) return null;
        let next; try { next = decodeURIComponent(decoded); } catch { return null; }
        if (next === decoded) break;
        decoded = next;
      }
    }
  } catch { return null; }
  return path;
}
/** A path writePath accepted, with each segment decoded the way GitHub reads it. */
export const decodedPath = (path: string) => path.split('/').map(part => {
  for (let next = decodeURIComponent(part); next !== part; next = decodeURIComponent(part)) part = next;
  return part;
}).join('/');
/** The route a write names, or null when no resource covers it. */
export function writeRoute(method: string, path: string): (Route & { number?: number; comment?: number }) | null {
  for (const entry of routes) {
    const match = entry.methods.includes(method) ? entry.pattern.exec(path) : null;
    if (match) return { ...entry, ...(entry.resource === 'shared' || entry.merge ? { number: Number(match[1]) } : entry.resource === 'comment' ? { comment: Number(match[1]) } : {}) };
  }
  return null;
}

// A body that cannot be sent as given: binary content holding a credential.
class Unsendable extends Error { constructor(readonly code: string, readonly detail: string) { super(code); } }
/**
 * The body GitHub receives. All strings use the publication allowlist. Base64 file content is redacted as text when it is UTF-8; binary content that
 * contains a known secret is refused instead of being corrupted. Every text body carries the bot's marker: a bot account
 * writes as an ordinary user, and the marker keeps its own comments and Issues from coming back as new events.
 */
function sanitize(entry: Route, body: unknown, redactor: Redactor, marker: string): unknown {
  const plain = (value: unknown): unknown => typeof value === 'string' ? publicText(value, redactor)
    : Array.isArray(value) ? value.map(plain) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)])) : value;
  const human = (value: unknown, title = false) => {
    if (typeof value !== 'string') return plain(value);
    const cleaned = publicText(value, redactor);
    return title ? cleaned.replace(/[\r\n]+/g, ' ').trim() : cleaned;
  };
  const marked = (value: unknown) => typeof value === 'string' ? value + '\n\n' + marker : value;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return entry.dispatch && body === undefined ? { return_run_details: true } : plain(body);
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (entry.human && key === 'title') result[key] = human(value, true);
    else if (entry.human && key === 'body') result[key] = marked(human(value));
    else if (entry.human === 'review' && key === 'comments' && Array.isArray(value))
      result[key] = value.map(item => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).map(([k, v]) => [k, k === 'body' ? marked(human(v)) : plain(v)])) : plain(item));
    else if (key === 'content' && typeof value === 'string' && (entry.base64 === 'always' || entry.base64 === 'encoding' && (body as any).encoding === 'base64')) result[key] = base64Content(value, redactor);
    else result[key] = plain(value);
  }
  if (entry.dispatch) result.return_run_details = true;
  return result;
}
function base64Content(value: string, redactor: Redactor): string {
  const data = Buffer.from(value, 'base64');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { if (redactor.contains(data)) throw new Unsendable('github_write_secret_in_content', 'The binary content contains a credential of this deployment.'); return value; }
  const cleaned = publicText(text, redactor);
  return cleaned === text ? value : Buffer.from(cleaned).toString('base64');
}

/** The useful part of GitHub's answer: identities, links and states, never whole objects. */
function summarize(value: any): any {
  if (Array.isArray(value)) return value.slice(0, 100).map(item => item && typeof item === 'object' && typeof item.name === 'string' ? item.name : summarize(item));
  if (!value || typeof value !== 'object') return value ?? null;
  const out: Record<string, unknown> = {};
  for (const key of ['id', 'number', 'html_url', 'state', 'title', 'name', 'ref', 'sha', 'merged', 'message', 'draft', 'workflow_run_id', 'run_url'])
    if (['string', 'number', 'boolean'].includes(typeof value[key])) out[key] = value[key];
  if (value.object?.sha) out.object = { sha: value.object.sha, type: value.object.type ?? null };
  if (value.commit?.sha) out.commit = { sha: value.commit.sha, html_url: value.commit.html_url ?? null };
  if (value.content?.path) out.content = { path: value.content.path, sha: value.content.sha ?? null, html_url: value.content.html_url ?? null };
  if (value.head && typeof value.head === 'object' && (value.head.ref || value.head.sha)) out.head = { ref: value.head.ref ?? null, sha: value.head.sha ?? null };
  if (value.base && typeof value.base === 'object' && (value.base.ref || value.base.sha)) out.base = { ref: value.base.ref ?? null, sha: value.base.sha ?? null };
  if (Array.isArray(value.labels)) out.labels = value.labels.map((l: any) => typeof l === 'string' ? l : l?.name).filter(Boolean);
  return out;
}
const urlOf = (value: any): string | null => {
  const url = value?.html_url ?? value?.content?.html_url ?? value?.commit?.html_url ?? null;
  return typeof url === 'string' && /^https:\/\//.test(url) ? url : null;
};

function githubWriteMediaExample(mediaMode: MediaPlanMode, scoped: boolean, samplePath?: string, kind: 'image' | 'link' = 'image'): string {
  const mediaEntry = samplePath ?? (mediaMode === 'assistant' ? 'resource:<id>' : '.tmp/shot.png');
  const markdownTarget = mediaMode === 'assistant' ? mediaEntry : `workspace:${mediaEntry}`;
  const markdownRef = kind === 'link' ? `[Recording](${markdownTarget})` : `![Screenshot](${markdownTarget})`;
  return JSON.stringify({
    ...(scoped ? { repository: 'owner/repo' } : {}),
    method: 'POST',
    path: '/issues/12/comments',
    key: '...',
    body: { body: markdownRef },
    media: [mediaEntry],
  });
}

function extractHumanMediaTexts(entry: Route, body: unknown): string[] {
  if (!entry.human || !body || typeof body !== 'object' || Array.isArray(body)) return [];
  const obj = body as Record<string, unknown>;
  const texts: string[] = [];
  if (typeof obj.body === 'string') texts.push(obj.body);
  if (entry.human === 'review' && Array.isArray(obj.comments)) {
    for (const item of obj.comments) {
      if (item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>).body === 'string') {
        texts.push((item as Record<string, unknown>).body as string);
      }
    }
  }
  return texts;
}

function applyHumanMediaTexts(entry: Route, body: unknown, rendered: string[]): unknown {
  if (!entry.human || !body || typeof body !== 'object' || Array.isArray(body)) return body;
  const obj = body as Record<string, unknown>;
  const out: Record<string, unknown> = { ...obj };
  let idx = 0;
  if (typeof obj.body === 'string') out.body = rendered[idx++];
  if (entry.human === 'review' && Array.isArray(obj.comments)) {
    out.comments = obj.comments.map(item =>
      item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>).body === 'string'
        ? { ...(item as Record<string, unknown>), body: rendered[idx++] }
        : item,
    );
  }
  return out;
}

/**
 * One github_write call. Returns what the agent sees: GitHub's useful answer, or an error it can act on. A rate limit is
 * thrown so the caller waits the same way it waits for reads.
 */
export async function githubWrite(context: WriteContext, args: unknown): Promise<any> {
  const { store, redactor: base, repository } = context;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { error: 'invalid_arguments' };
  const input = args as Record<string, unknown>, method = String(input.method ?? '').toUpperCase(), path = writePath(input.path), key = typeof input.key === 'string' ? input.key.trim() : '';
  if (Object.keys(input).some(name => !['method', 'path', 'body', 'key', 'merge_request', 'media'].includes(name)) || !(writeMethods as readonly string[]).includes(method) || !path || !key || key.length > 120
    || input.body !== undefined && (input.body === null || typeof input.body !== 'object')
    || input.merge_request !== undefined && (typeof input.merge_request !== 'string' || input.merge_request.length > 500))
    return { error: 'invalid_arguments', detail: 'github_write takes method (POST, PATCH, PUT or DELETE), a repository-relative path without a query, an optional JSON object body, a key of up to 120 characters, optional media paths for Markdown routes and, only for a merge, an optional merge_request.' };
  if (input.body !== undefined && Buffer.byteLength(JSON.stringify(input.body)) > 1024 * 1024) return { error: 'github_write_body_too_large', detail: 'The request body exceeds 1 MiB.' };
  // Every known credential of this deployment is redacted, not only the ones this caller holds.
  const redactor = registeredRedactor(store);
  for (const value of base.values) redactor.add(value);
  const entry = writeRoute(method, path), marker = digest(context.scope + '\n' + key).slice(0, 24);
  const request = { scope: context.scope, key, repository: String(repository.id), actor: JSON.stringify(context.actor), method, path, marker, digest: '' };
  const audit = (state: string, status: number | null, url: string | null) => store.audit(auditActor(context.actor), 'github.write.' + state,
    `${method} ${path}${status ? ' ' + status : ''}${url ? ' ' + url : ''}`, String(repository.id));
  const refuse = async (error: string, detail?: string, extra: Record<string, unknown> = {}) => {
    await recordWrite(store, request, 'refused', error);
    audit('refused', null, null);
    return { error, ...extra, ...(detail ? { detail } : {}) };
  };
  if (!entry) return refuse('github_write_route_unsupported', `${method} ${path} is not a supported repository write. Supported: Issues, comments, labels, assignees, milestones, pull requests, reviews, review comments, files and Git refs, merges, workflow dispatches, and Actions run/job reruns or cancellations.`);
  if (input.merge_request !== undefined && !entry.merge && !entry.move) return { error: 'invalid_arguments', detail: 'merge_request goes only with PUT /pulls/{n}/merge or a write that moves the default branch.' };
  // CI changes are bot pull requests that people review and merge. github_write's token never has the Workflows
  // permission, so GitHub refuses a ref update that would change .github/workflows/; a file write there is refused here,
  // matched on the decoded path GitHub will see (writePath already refused segments that do not decode).
  if (entry.resource === 'contents' && /^\/contents\/\.github\/workflows(?:\/|$)/i.test(decodedPath(path)))
    return refuse('github_workflow_write_forbidden', 'github_write never changes .github/workflows/. A CI change is delivered as a bot pull request through a development task, reviewed and merged by people.');
  // Assistants and groups change code only through project tasks (#1540), whatever their tier and the project's settings.
  if ((context.actor.kind === 'service' || context.actor.kind === 'management') && projectOnlyRoute(entry, input.body))
    return refuse('github_write_route_unavailable', `${method} ${path} is not offered to assistants and groups: they never open pull requests, change their base, update their branches, dismiss reviews or write files, Git objects or refs, even where the project allows direct branch writes. Ask the repository's project team for code changes with a task; nothing was sent.`);
  // The ladder (#1540): the project's capability ceiling and the caller's own tier must both reach the route's tier, and a
  // direct branch write needs the project to allow it. All three are read live, here and again right before sending.
  const needed = routeTier(entry, input.body), repositoryId = String(repository.id);
  const aboveCeiling = async () => {
    const policy = await readPolicy(store, repositoryId);
    if (!policy?.enabled) return refuse('project_disabled', 'This project was disabled. Nothing was sent.');
    const ceiling = projectCeiling(store, repositoryId, policy);
    return covers(ceiling, needed) ? null : refuse('capability_ceiling', `This project's capability ceiling is ${ceiling} (${ceilingTitles[ceiling]}); ${method} ${path} needs ${needed} (${ceilingTitles[needed]}). Nothing was sent; a project administrator can raise the ceiling.`, { needed, ceiling });
  };
  const permits = async (resource: WriteResource) => context.allowed ? await context.allowed({ resource, operation: entry.operation, needed, method, path }) : covers(await context.tier(), needed);
  const belowTier = async (detail?: string) => {
    const tier = await context.tier();
    return refuse('github_write_tier_insufficient', detail ?? `Your GitHub write tier is ${tier} (${ceilingTitles[tier]}); ${method} ${path} needs ${needed} (${ceilingTitles[needed]}). Nothing was sent.`, { needed, tier });
  };
  const directlyRefused = async () => entry.direct && !directBranchWrites(store, repositoryId, await readPolicy(store, repositoryId) ?? {})
    ? refuse('direct_branch_writes_disabled', `This project does not allow direct branch writes, so ${method} ${path} was not sent. Deliver code changes as a bot branch and pull request (push_bot_branch, then open the pull request); a project administrator can allow direct branch writes in the project settings.`)
    : null;
  const mediaMode: MediaPlanMode = (context.actor.kind === 'service' || context.actor.kind === 'management') && context.mediaMode === 'assistant'
    ? 'assistant'
    : 'task_workspace';
  const scoped = context.actor.kind === 'service' || context.actor.kind === 'management';
  const mediaTexts = extractHumanMediaTexts(entry, input.body);
  const bodyObj = bodyOf(input.body);
  const patchingPull = method === 'PATCH' && /^\/pulls\/[1-9]\d{0,9}$/.test(path);
  const hasPatchDraft = patchingPull && Object.prototype.hasOwnProperty.call(bodyObj, 'draft');
  if (hasPatchDraft && typeof bodyObj.draft !== 'boolean') {
    return refuse('invalid_arguments', 'PATCH /pulls/{n} accepts boolean draft (true or false) only.');
  }
  const patchDraftTarget: boolean | undefined = hasPatchDraft ? (bodyObj.draft as boolean) : undefined;
  if (entry.human && Object.prototype.hasOwnProperty.call(bodyObj, 'media')) {
    const sample = mediaMode === 'assistant' && mediaTexts.some(text => text.includes('workspace:')) && !mediaTexts.some(text => text.includes('resource:'))
      ? 'workspace:<path>'
      : undefined;
    const siblings = scoped ? 'repository, method, path, key, and body' : 'method, path, key, and body';
    return refuse(
      'pull_request_media_invalid',
      `Invalid placement: "media" was passed inside "body" (body.media), which is not a GitHub REST API field. `
      + `Remove "media" from "body" and pass it only as a top-level github_write parameter alongside ${siblings} (never nested inside body). `
      + `Example top-level call shape: ${githubWriteMediaExample(mediaMode, scoped, sample)}`,
    );
  }
  let mediaPlan: ReturnType<typeof planMarkdownMedia> | null = null;
  if (input.media !== undefined || mediaTexts.some(text => text.includes('workspace:') || (mediaMode === 'assistant' && text.includes('resource:')))) {
    if (!entry.human) return refuse('github_write_media_unsupported_route', 'media can only be attached to routes with Markdown body text (Issues, pull requests, comments, and reviews).');
    try {
      mediaPlan = planMarkdownMedia(mediaTexts, input.media, {
        mode: mediaMode,
        baseDir: context.mediaBaseDir,
        exampleCall: (samplePath, kind) => githubWriteMediaExample(
          mediaMode,
          scoped,
          publicText(samplePath, redactor) === samplePath ? samplePath : undefined,
          kind,
        ),
      });
    }
    catch (error) {
      if (error instanceof TaskError) return refuse(error.code, error.detail);
      throw error;
    }
    if (mediaPlan.paths.length && !context.collectMedia) {
      return refuse('github_write_media_unavailable', mediaMode === 'assistant'
        ? 'This github_write caller has no media collector configured.'
        : 'This github_write caller has no task workspace to read workspace media files.');
    }
  }
  let body: unknown;
  try { body = sanitize(entry, input.body, redactor, `<!-- dept-bot-write:${marker} -->`); }
  catch (error) { if (error instanceof Unsendable) return refuse(error.code, error.detail); throw error; }
  request.digest = mediaPlan?.paths.length
    ? digest(JSON.stringify([String(repository.id), method, path, body ?? null, mediaPlan.paths]))
    : digest(JSON.stringify([String(repository.id), method, path, body ?? null]));
  const responseFields = (response: any) => response && typeof response === 'object' && !Array.isArray(response) ? response : { result: response };
  const unverified = () => ({ error: 'github_write_unknown', detail: `An earlier call with key "${key}" may have reached GitHub. Verify its result before taking another action.` });
  const settleEarlier = (row: NonNullable<Awaited<ReturnType<typeof priorWriteClaim>>>) => {
    if (row.frozen) return { error: 'github_write_unknown', detail: `Multiple earlier writes with key "${key}" may have reached GitHub. The key is frozen for verification.` };
    if (row.request_digest !== request.digest) return { error: 'github_write_key_conflict', detail: `Key "${key}" was already used for ${row.method} ${row.path} with another body. Use a new key for a different write.` };
    if (row.state === 'sent') return { ...responseFields(JSON.parse(String(row.response ?? 'null'))), status: row.status, replayed: true };
    return null;
  };
  const previous = await priorWriteClaim(store, request.scope, key);
  if (previous) { const settled = settleEarlier(previous); if (settled) return settled; }
  const ceilingRefusal = await aboveCeiling();
  if (ceilingRefusal) return ceilingRefusal;
  // The resources this caller may write for the route; an Issue-or-PR route is narrowed to its object's kind below.
  const candidates: WriteResource[] = entry.resource === 'shared' || entry.resource === 'comment' ? ['issues', 'pull_requests'] : [entry.resource];
  const permitted: WriteResource[] = [];
  for (const candidate of candidates) if (await permits(candidate)) permitted.push(candidate);
  if (!permitted.length) return belowTier();
  const directRefusal = await directlyRefused();
  if (directRefusal) return directRefusal;
  const policyRefusal = (policy: AutoMergePolicy, own: boolean, number: number, reason: string) => refuse('auto_merge_not_allowed',
    `This project's auto-merge policy is ${policy}${policy === 'non_bot_only' ? ` and #${number} is the bot's own pull request` : ''}, so merging it needs a maintainer's explicit request for it. ${reason} Nothing was sent.`,
    { policy, bot_pull_request: own });
  const issued: GitHub[] = [];
  let sending = false;
  let reconciling = !!previous;
  // identify: also learn the bot's own GitHub account (actorId), which tells the bot's pull requests apart.
  const client = async (permissions: Record<string, string>, requested = false, identify = false) => {
    const github = new GitHub(store, repository, redactor, context.guard, context.apiUrl);github.purpose = 'github_write';
    issued.push(github);
    await github.connect(false, requested ? undefined : { ...permissions, metadata: 'read' }, requested ? { ...permissions, metadata: 'read' } : undefined, identify);
    return github;
  };
  const publishBotPrCheckIfNeeded = async (syncResult: BotPrWriteSyncResult | null) => {
    if (!syncResult) return;
    if (syncResult.checkCandidate) {
      await publishBotPrCodeReviewCheckRunIfVerified({
        store,
        repository,
        candidate: syncResult.checkCandidate,
        redactor,
        guard: context.guard,
        apiUrl: context.apiUrl,
        taskId: context.actor.task_id ?? null,
      });
    } else if (syncResult.deferredReason === 'draft_pr' && context.actor.task_id) {
      await insertTaskLog(store, { id: String(context.actor.task_id), repository_id: repositoryId }, JSON.stringify({
        type: 'review_check_run_deferred',
        source: 'bot',
        pr_number: syncResult.prNumber,
        reason: 'draft_pr',
        detail: `Bot PR #${syncResult.prNumber} 以草稿状态创建，launchpad/code-review Check Run 延后至解除草稿后发布。`,
      })).catch(() => {});
    }
  };
  const recover = async (row: NonNullable<Awaited<ReturnType<typeof priorWriteClaim>>>, resource: WriteResource) => {
    const settled = settleEarlier(row);
    if (settled) return settled;
    if (!row.frozen && row.marker && entry.human) {
      const reader = await client({ [resource]: 'read' }, true, true);
      const value = await findWriteMarker(reader, method, path, row.marker);
      if (value) {
        const response = summarize(value), url = urlOf(value), status = method === 'POST' ? 201 : 200;
        let syncResult: BotPrWriteSyncResult | null = null;
        const committed = await store.pg.transaction(async () => {
          if (!await confirmWrite(store, row.id, status, url, response)) return false;
          syncResult = await syncBotPullRequestAfterWrite(store, repository, context.actor, method, path, value, input.body);
          return true;
        });
        if (committed) {
          audit('sent', status, url);
          await publishBotPrCheckIfNeeded(syncResult);
        }
        const current = await priorWriteClaim(store, request.scope, key);
        if (current) { const replay = settleEarlier(current); if (replay) return replay; }
      }
    }
    return unverified();
  };
  try {
    let resource: WriteResource = permitted[0]!;
    if (entry.resource === 'shared' || entry.resource === 'comment') {
      // Which kind of object the number or comment belongs to, read with a read-only token before any write token exists.
      const reader = await client({ issues: 'read', pull_requests: 'read' }, true);
      let number = entry.number;
      if (entry.comment) {
        const comment = await reader.request('GET', reader.path('/issues/comments/' + entry.comment), undefined, true);
        number = Number(/\/issues\/(\d+)$/.exec(String(comment?.issue_url ?? ''))?.[1]);
        if (!comment || !Number.isSafeInteger(number)) return await refuse('github_write_target_missing', `Comment ${entry.comment} was not found in this repository.`);
      }
      const object = await reader.request('GET', reader.path('/issues/' + number), undefined, true);
      if (!object) return await refuse('github_write_target_missing', `Issue or pull request #${number} was not found in this repository.`);
      resource = object.pull_request ? 'pull_requests' : 'issues';
      if (!permitted.includes(resource)) return await belowTier(`#${number} is ${resource === 'pull_requests' ? 'a pull request' : 'an Issue'}; this write is not allowed on it for you. Nothing was sent.`);
    }
    if (previous) return await recover(previous, resource);
    // A merge (#1170): read the pull request, apply the auto-merge policy (checking the maintainer's request where it needs
    // one) and learn whether its base branch requires a merge queue, all before any write token exists.
    let merging: { number: number; pr: any; own: boolean; request: string | null; queued: boolean } | null = null;
    // A write that moves the default branch without a pull request (#1170): gated like the bot's own merge.
    let moving: { branch: string; request: string | null } | null = null;
    if (entry.merge) {
      const reader = await client({ pull_requests: 'read', issues: 'read', contents: 'read' }, true, true), number = entry.number!;
      const pr = await reader.request('GET', reader.path('/pulls/' + number), undefined, true);
      if (!pr) return await refuse('github_write_target_missing', `Pull request #${number} was not found in this repository.`);
      // Workflow changes must always be reviewed and merged by a human maintainer on GitHub, never through github_write
      // (even under auto_merge_policy=allow_all or on a PAT bot account). Fail closed if PR files cannot be verified.
      const prFiles = await pullRequestChangedFiles(reader, number);
      if (!prFiles || prFiles.length >= 3000) {
        return await refuse('github_workflow_merge_check_unavailable', `Could not verify whether pull request #${number} modifies .github/workflows/ (${!prFiles ? 'failed to list PR files' : 'PR exceeds 3000-file API limit'}). Nothing was sent; a human maintainer must review and merge it on GitHub.`);
      }
      const touchedWorkflows = touchedWorkflowFiles(prFiles);
      if (touchedWorkflows.length) {
        return await refuse('github_workflow_write_forbidden', `Pull request #${number} modifies .github/workflows/ (${formatWorkflowPaths(touchedWorkflows)}). Workflow changes are never merged through github_write (even under auto_merge_policy=allow_all); a human maintainer must review and merge this pull request on GitHub.`, { files: touchedWorkflows });
      }
      const own = await isBotPullRequest(store, repositoryId, number, pr.user ?? null, reader.actorId), policy = autoMergePolicy(store, repositoryId, await readPolicy(store, repositoryId) ?? {});
      let request: string | null = null;
      if (mergeNeedsRequest(policy, own)) {
        const checked = await verifyMergeRequest(context, reader, number, input.merge_request);
        if ('reason' in checked) return await policyRefusal(policy, own, number, checked.reason);
        request = checked.source;
      }
      const base = String(pr.base?.ref ?? '');
      const queue = await baseMergeQueueState(reader, base);
      // Not knowing whether the base branch requires a queue never becomes a direct merge GitHub may refuse halfway.
      if (queue.state === 'unknown') return await refuse('merge_queue_unknown', `Could not read whether ${base} requires a merge queue (its rules, branch protection and GitHub's mergeQueue were unreadable with this installation's token). Nothing was sent; a person can merge it, or try again once the repository's rules can be read.`, { base });
      merging = { number, pr, own, request, queued: queue.state === 'enabled' };
      // The approval gate: an enforced policy that does not allow this head's merge refuses the platform's merge, whether
      // it would go through the merge queue or be a direct merge. Nothing is sent.
      const gate = await approvalGateMergeDecision({ store, repositoryId, prNumber: number, headSha: String(pr.head?.sha ?? ''), initiator: 'github_write', via: queue.state === 'enabled' ? 'enqueue' : 'merge' });
      if (!gate.allowed) return await refuse('approval_gate_blocked', `Pull request #${number} is held back by the repository's approval policy: ${gate.detail} Nothing was sent.`, { approval_gate: gate.reason });
    } else if (entry.move) {
      const reader = await client({ contents: 'read', issues: 'read', pull_requests: 'read' }, true);
      const branch = movedBranch(entry, path, input.body, reader.defaultBranch), policy = autoMergePolicy(store, repositoryId, await readPolicy(store, repositoryId) ?? {});
      if (branch === reader.defaultBranch && mergeNeedsRequest(policy, true)) {
        const checked = await verifyMergeRequest(context, reader, null, input.merge_request);
        if ('reason' in checked) return await refuse('auto_merge_not_allowed', moveRefusal(policy, branch, checked.reason), { policy, default_branch: branch });
        moving = { branch, request: checked.source };
      } else if (branch === reader.defaultBranch) moving = { branch, request: null };
    }
    // Exactly the needed resources and levels: GitHub refuses the token for anything else.
    const wanted = routeTokenPermissions(entry, input.body, resource);
    const requestedPermissions = Object.fromEntries(
      Object.entries(wanted).filter((item): item is [WriteResource, WritePermissionLevel] => item[1] === 'read' || item[1] === 'write'),
    );
    const github = await client(requestedPermissions);
    if ((github.isAppInstallation || github.expiresAt) && !writeTokenScopeValid(github.permissions, wanted))
      return await refuse('github_write_token_scope_invalid', 'GitHub returned a token with other permissions than requested for this write; nothing was sent.');
    let collectedMedia: StoredMedia[] | undefined;
    if (mediaPlan?.paths.length) {
      try { collectedMedia = await context.collectMedia!(mediaPlan.paths); }
      catch (error) {
        if (error instanceof TaskError) return await refuse(error.code, error.detail);
        throw error;
      }
    }
    let effectiveBody: unknown = input.body;
    if (collectedMedia?.length && mediaPlan) {
      const formatsBySource = new Map(collectedMedia.map(file => [file.source, file.path.slice(file.path.lastIndexOf('.') + 1)]));
      try { mediaPlan.assertFormats(formatsBySource); }
      catch (error) {
        if (error instanceof TaskError) return await refuse(error.code, error.detail);
        throw error;
      }
      let hosted;
      try { hosted = await publishHostedMedia(github, collectedMedia); }
      catch (error) {
        if (error instanceof TaskError) return await refuse(error.code, error.detail);
        throw error;
      }
      const bySource = new Map(collectedMedia.map(file => [file.source, file.path]));
      let missingUrl = false;
      const rendered = mediaPlan.renderAll(source => {
        const url = hostedMediaUrl(hosted, bySource.get(source) ?? '');
        if (!url) { missingUrl = true; return ''; }
        return url;
      });
      if (missingUrl) return await refuse('pull_request_media_unconfirmed', 'The hosted media has no confirmed URL.');
      effectiveBody = applyHumanMediaTexts(entry, input.body, rendered);
    }
    await context.guard();
    const lowered = await aboveCeiling();
    if (lowered) return lowered;
    if (!await permits(resource)) return await belowTier();
    const closed = await directlyRefused();
    if (closed) return closed;
    if (merging) {
      // Read again right before sending: the head's evaluation, like the policy, may have changed while the merge was prepared.
      const gate = await approvalGateMergeDecision({ store, repositoryId, prNumber: merging.number, headSha: String(merging.pr.head?.sha ?? ''), initiator: 'github_write', via: merging.queued ? 'enqueue' : 'merge' });
      if (!gate.allowed) return await refuse('approval_gate_blocked', `Pull request #${merging.number} is held back by the repository's approval policy: ${gate.detail} Nothing was sent.`, { approval_gate: gate.reason });
    }
    if (merging && !merging.request) {
      const policy = autoMergePolicy(store, repositoryId, await readPolicy(store, repositoryId) ?? {});
      if (mergeNeedsRequest(policy, merging.own)) return await policyRefusal(policy, merging.own, merging.number, 'The policy changed while the merge was prepared.');
    }
    if (moving && !moving.request) {
      const policy = autoMergePolicy(store, repositoryId, await readPolicy(store, repositoryId) ?? {});
      if (mergeNeedsRequest(policy, true)) return await refuse('auto_merge_not_allowed', moveRefusal(policy, moving.branch, 'The policy changed while the write was prepared.'), { policy, default_branch: moving.branch });
    }
    const claimed = await claimWrite(store, request);
    if ('previous' in claimed) { reconciling = true; return await recover(claimed.previous, resource); }
    const { id } = claimed;
    sending = true;
    let remoteReturned = false;
    try {
      // Token issuance may have registered a new exact value since the idempotency digest was computed.
      const outgoing = () => sanitize(entry, effectiveBody, registeredRedactor(store, redactor), `<!-- dept-bot-write:${marker} -->`);
      let response: any, url: string | null = null, value: unknown;
      if (merging?.queued) {
        // The base branch requires a merge queue: the same merge is GitHub's enqueuePullRequest, pinned to the head the agent
        // named (sha) or the one it read. The queue's own settings choose the merge method.
        const head = typeof (input.body as any)?.sha === 'string' ? (input.body as any).sha : String(merging.pr.head?.sha ?? '');
        response = { number: merging.number, merged: false, queued: true, sha: head, merge_queue: await enqueuePullRequest(github, String(merging.pr.node_id), head) };
      } else if (patchDraftTarget !== undefined) {
        // GitHub's REST PATCH /pulls/{n} does not accept `draft`; strip `draft` from REST fields and apply draft state
        // transitions via GitHub's official GraphQL markPullRequestReadyForReview / convertPullRequestToDraft mutation
        // under the same `pull_requests: write` token.
        const hasRestFields = Object.keys(stripDraftField(effectiveBody)).length > 0;
        let prValue: any;
        if (hasRestFields) {
          prValue = await github.request(method, github.path(path), () => stripDraftField(outgoing()));
          remoteReturned = true;
        } else {
          prValue = await github.request('GET', github.path(path));
        }
        if (Boolean(prValue?.draft) !== patchDraftTarget) {
          const nodeId = typeof prValue?.node_id === 'string' ? prValue.node_id.trim() : '';
          if (!nodeId) {
            stop('github_graphql_failed', 'failed', `Pull request at ${path} did not return a node_id required to update draft status.`);
          }
          const data = await github.graphql(
            patchDraftTarget ? CONVERT_PR_DRAFT_MUTATION : MARK_PR_READY_MUTATION,
            { id: nodeId },
          );
          const mutated = patchDraftTarget
            ? data?.convertPullRequestToDraft?.pullRequest
            : data?.markPullRequestReadyForReview?.pullRequest;
          if (!mutated || typeof mutated !== 'object') {
            stop('github_graphql_failed', 'failed', `GitHub GraphQL did not return updated pull request state for ${path}.`);
          }
          remoteReturned = true;
          const nextState = typeof mutated.state === 'string'
            ? (mutated.state.toUpperCase() === 'OPEN' ? 'open' : 'closed')
            : prValue.state;
          const nextHeadSha = typeof mutated.headRefOid === 'string' && /^[a-f0-9]{40}$/i.test(mutated.headRefOid)
            ? mutated.headRefOid
            : prValue.head?.sha;
          prValue = {
            ...prValue,
            draft: Boolean(mutated.isDraft),
            state: nextState,
            ...(typeof mutated.createdAt === 'string' ? { created_at: mutated.createdAt } : {}),
            ...(typeof mutated.updatedAt === 'string' ? { updated_at: mutated.updatedAt } : {}),
            ...(prValue.head || nextHeadSha ? { head: { ...(prValue.head ?? {}), ...(nextHeadSha ? { sha: nextHeadSha } : {}) } } : {}),
          };
        }
        value = prValue;
        response = summarize(value); url = urlOf(value);
      } else {
        value = await github.request(method, github.path(path), outgoing);
        response = summarize(value); url = urlOf(value);
      }
      remoteReturned = true;
      if (moving?.request && response && typeof response === 'object' && !Array.isArray(response)) response = { ...response, merge_request: moving.request };
      if (merging) {
        response = { ...response, via: merging.queued ? 'merge_queue' : 'merge', ...(merging.request ? { merge_request: merging.request } : {}) };
        url = typeof merging.pr.html_url === 'string' && /^https:\/\//.test(merging.pr.html_url) ? merging.pr.html_url : null;
      }
      const status = github.status || 200;
      let syncResult: BotPrWriteSyncResult | null = null;
      const committed = await store.pg.transaction(async () => {
        if (!await confirmWrite(store, id, status, url, response)) return false;
        syncResult = await syncBotPullRequestAfterWrite(store, repository, context.actor, method, path, value, input.body);
        return true;
      });
      // A workflow dispatch is remembered once its write is confirmed, so its run can be matched later.
      if (committed && entry.dispatch) {
        const wfMatch = /^\/actions\/workflows\/([^/]+)\/dispatches$/.exec(path);
        const rawRef = typeof (input.body as any)?.ref === 'string' ? String((input.body as any).ref) : '';
        const runIdVal = Number.isSafeInteger(Number(response?.workflow_run_id)) && Number(response.workflow_run_id) > 0
          ? Number(response.workflow_run_id)
          : null;
        if (wfMatch && rawRef) {
          let decodedWf = wfMatch[1]!;
          try { decodedWf = decodeURIComponent(decodedWf); } catch { /* keep raw */ }
          await recordBotWorkflowDispatch(store, {
            repositoryId,
            taskId: context.actor.task_id ?? null,
            source: 'github_write',
            dispatchKey: `github_write:${key}`,
            workflow: decodedWf,
            ref: rawRef,
            inputsDigest: request.digest,
            state: 'sent',
            runId: runIdVal,
            htmlUrl: url,
            dispatchedAtMs: Date.now(),
          });
        }
      }
      if (committed) {
        audit('sent', status, url);
        await publishBotPrCheckIfNeeded(syncResult);
      }
      return { ...responseFields(response), status };
    } catch (error) {
      if (error instanceof Unsendable) {
        await finishUnconfirmedWrite(store, id, 'refused', null, error.code);
        audit('refused', null, null);
        return { error: error.code, detail: error.detail };
      }
      if (!(error instanceof TaskError)) { await finishUnconfirmedWrite(store, id, 'unknown', null, 'github_response_unknown'); throw error; }
      const unknown = remoteReturned || ['github_response_unknown', 'github_invalid_response', 'github_response_too_large', 'github_http_408', 'github_graphql_error'].includes(error.code);
      const status = Number(/^github_(?:http|permission)_(\d+)$/.exec(error.code)?.[1]) || null;
      await finishUnconfirmedWrite(store, id, unknown ? 'unknown' : 'failed', status, error.code);
      audit(unknown ? 'unknown' : 'failed', status, null);
      // A stopped caller (cancelled task, revoked binding) ends; a rate limit waits like reads do; GitHub's refusals are observations.
      if (error.code === 'github_rate_limited') throw error;
      await context.guard();
      return { error: error.code, detail: redactor.text(error.detail || 'GitHub refused the write.'),
        ...(unknown ? { instruction: 'The write may have reached GitHub. Read GitHub to check before writing again with a new key.' } : {}) };
    }
  } catch (error) {
    // Failures before anything was sent: a missing installation permission, a revoked installation, an unreachable GitHub.
    if (sending || !(error instanceof TaskError)) throw error;
    if (reconciling) {
      if (error.code === 'github_rate_limited') throw error;
      await context.guard();
      return unverified();
    }
    await recordWrite(store, request, 'failed', error.code);
    audit('failed', null, null);
    if (error.code === 'github_rate_limited') throw error;
    await context.guard();
    return { error: error.code, detail: redactor.text(error.detail || 'The write could not be prepared; nothing was sent.') };
  } finally {
    for (const github of issued) await github.revokeTokens('github_write');
  }
}
/** The branch a move route writes: a file's branch (the default branch when none is named), a ref's branch, a merge's base. */
function movedBranch(entry: Route, path: string, body: unknown, defaultBranch: string): string | null {
  const fields = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (entry.move === 'contents') return typeof fields.branch === 'string' && fields.branch ? fields.branch.replace(/^refs\/heads\//, '') : defaultBranch;
  if (entry.move === 'merges') return typeof fields.base === 'string' ? fields.base.replace(/^refs\/heads\//, '') : null;
  return /^\/git\/refs\/heads\/(.+)$/.exec(decodedPath(path))?.[1] ?? null;
}
const moveRefusal = (policy: AutoMergePolicy, branch: string, reason: string) => `This project's auto-merge policy is ${policy}: a write that moves the default branch (${branch}) without a pull request counts as merging the bot's own change, so it needs a maintainer's explicit request. ${reason} Prefer a branch, a pull request and PUT /pulls/{n}/merge. Nothing was sent.`;

/**
 * The maintainer's request a merge rests on (#1170), checked rather than believed: a comment, review or review comment on
 * this very pull request (number) by someone with write access who is not the bot, or the message this conversation turn
 * answers, sent by a person whose live authority writes tasks in the project. A write that moves the default branch has no
 * pull request (number null): its link may be on any Issue or pull request of the repository. What the words ask for is
 * the agent's to judge.
 */
async function verifyMergeRequest(context: WriteContext, reader: GitHub, number: number | null, value: unknown): Promise<{ source: string } | { reason: string }> {
  const { store, repository } = context, repositoryId = String(repository.id);
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return { reason: 'No merge_request was given: pass the link to the maintainer\'s comment, review or review comment on this pull request that asks for this merge, or "current_message" for the conversation message you are answering.' };
  if (text === 'current_message') {
    if (!context.speaker) return { reason: 'There is no conversation message in this call: pass the link to the maintainer\'s comment, review or review comment on this pull request.' };
    const principal = context.speaker();
    if (!principal) return { reason: 'The sender of the message you are answering is not linked to a platform account, so their write access cannot be checked.' };
    if (!principalMaintainer(store, principal, repositoryId)) return { reason: 'The sender of the message you are answering does not have write access to this repository.' };
    return { source: 'current_message' };
  }
  const full = reader.fullName || String(repository.full_name);
  const match = /^https:\/\/github\.com\/([^/#?]+\/[^/#?]+)\/(?:pull|issues)\/(\d+)#(?:(issuecomment|pullrequestreview)-(\d+)|discussion_r(\d+))$/.exec(text);
  const where = number === null ? `an Issue or pull request of ${full}` : `pull request #${number} of ${full}`;
  if (!match || match[1]!.toLowerCase() !== full.toLowerCase() || number !== null && Number(match[2]) !== number)
    return { reason: `merge_request must be the link to a comment (#issuecomment-…), review (#pullrequestreview-…) or review comment (#discussion_r…) on ${where}, or "current_message".` };
  const kind = match[3] ?? 'discussion', id = match[4] ?? match[5], linked = Number(match[2]);
  const item = await reader.request('GET', reader.path(kind === 'issuecomment' ? '/issues/comments/' + id : kind === 'pullrequestreview' ? `/pulls/${linked}/reviews/${id}` : '/pulls/comments/' + id), undefined, true);
  const on = kind === 'issuecomment' ? /\/issues\/(\d+)$/.exec(String(item?.issue_url ?? ''))?.[1] : /\/pulls\/(\d+)$/.exec(String(item?.pull_request_url ?? ''))?.[1];
  if (!item || Number(on) !== linked) return { reason: `${text} was not found on ${number === null ? `#${linked}` : `pull request #${number}`}.` };
  // The bot writes as an ordinary user under a bot account; its own account (live, else as last recorded) and its marker
  // both say it was the bot.
  const author = item.user, bot = reader.actorId || (await store.pg.sql`SELECT actor_id FROM github_actors WHERE account_id=${String(repository.account_id)}`)[0]?.actor_id;
  if (!/^[1-9]\d*$/.test(String(author?.id ?? '')) || author.type === 'Bot' || String(author.id) === String(bot ?? '') || /<!-- dept-bot[:-]/.test(String(item.body ?? '')))
    return { reason: `${text} was written by a bot, not by a maintainer.` };
  if (!await githubMaintainer(store, repositoryId, String(author.id)))
    return { reason: `@${author.login ?? author.id} has no write access to ${full} in the platform's record of the repository's collaborators, so their request does not allow this merge.` };
  return { source: typeof item.html_url === 'string' && /^https:\/\//.test(item.html_url) ? item.html_url : text };
}
const auditActor = (actor: WriteActor) => actor.principal_id ? String(actor.principal_id)
  : actor.service_role_id ? 'service:' + actor.service_role_id
  : actor.kind === 'script' ? 'script:' + (actor.trigger_id ?? 'automation')
  : 'role:' + (actor.role ?? actor.kind);

/** Positive evidence of this operation. Absence, including an incomplete list, never frees the key. */
async function findWriteMarker(reader: GitHub, method: string, path: string, marker: string): Promise<any> {
  let lookup: string;
  if (method === 'PATCH' || method === 'PUT') lookup = path;
  else if (path === '/issues' || path === '/pulls') lookup = path + '?state=all&sort=created&direction=desc&per_page=100';
  else if (/^\/(?:issues\/\d+\/comments|pulls\/\d+\/(?:reviews|comments))$/.test(path)) lookup = path + '?per_page=100';
  else return;
  const found = await reader.request('GET', reader.path(lookup), undefined, true);
  if (!reader.actorId) return;
  const matches = (Array.isArray(found) ? found : [found]).filter(item => item &&
    String(item.user?.id) === String(reader.actorId) && String(item.body ?? '').includes(`<!-- dept-bot-write:${marker} -->`));
  if (matches.length === 1) return matches[0];
}
