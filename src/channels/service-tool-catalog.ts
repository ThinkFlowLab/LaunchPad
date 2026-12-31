import { readToolResult } from '../agent/tool-results.js';
import type { Json } from '../core/security.js';
import { listOpenPullRequestsTool, repositoryTools } from '../agent/exploration.js';
import { LIST_OPEN_PULL_REQUESTS_TOOL_NAME } from '../github/open-prs.js';
import { PREPARE_PERSONAL_PR_MERGE_TOOL_NAME } from '../personal-delegates/feishu-merge.js';
import { conversationHistoryTools } from '../roles/conversation.js';
import { permitsTool, githubReadScopes, type RolePermissions } from '../roles/permissions.js';
import { groupAssistant } from '../service-roles/roles.js';
import { assistantComputerNames, assistantComputerTools, computerPermission } from '../service-roles/assistant-computers.js';
import { checkoutRepositoryName } from '../service-roles/checkout.js';
import { contractSchema, taskCreationContractSchema } from '../management/catalog.js';
import { ownTaskNames } from '../service-roles/own-tasks.js';
import { webSearchName, webSearchTool } from '../service-roles/web-search.js';
import { webReadName, webReadTool } from '../service-roles/web-read.js';
import { computerMediaTools, mediaTools, mediaViewTools, mediaPermission } from './media.js';
import { sendMessageName } from '../service-roles/stage-messages.js';
import { conversationScheduleName } from './schedules.js';
import { conversationSubscriptionName, eventFilterScriptAssistName } from './event-catalog.js';
import { makeReadSkillTool, readSkillName, resolveServiceRoleSkills } from '../service-roles/skills.js';
import { feishuCardToolName } from './cards.js';
import { replyTargetToolName } from './reply-target.js';
import { SUBMIT_FEEDBACK_TOOL_NAME } from '../feedback/tool.js';
import { PLATFORM_CALL_TOOL_NAME, platformCallTool } from '../service-roles/platform-call.js';

const fn = (name: string, description: string, properties: Json, required: string[] = []) => ({ type: 'function', function: { name, description,
  parameters: { type: 'object', properties, required, additionalProperties: false } } });
const repository = { type: 'string', description: 'Repository full name (owner/name) as returned by list_projects.' };
export const listChatMembers = 'list_chat_members';
// The task-scoped exploration tools, with the repository chosen per call and checked against the group's scope.
const allRepoTools = [...repositoryTools, listOpenPullRequestsTool];
const scoped = (name: string) => {
  const tool = allRepoTools.find(t => t.function.name === name)!.function;
  return fn(name, tool.description.replace(/\s*Call github_read_token first\./g, '') + ' The repository argument selects one repository from list_projects; any other repository is refused.',
    { repository, ...tool.parameters.properties }, ['repository', ...tool.parameters.required]);
};

/** Single-source schemas for project task mutations (exposed on demand via `platform_call` endpoints `tasks/create` and `tasks/manage`). */
export const manageProjectTaskTool = fn(
  'manage_project_task',
  'Change a task of a repository in scope through the management service, after reading its current revision: add an instruction for the task (instructions), change its goal, scope or acceptance criteria (contract), cancel, pause or retry it. Which operations you may use depends on your permissions; you never direct a single role. The receipt alone proves the effect. A management_revision_conflict refusal carries the task\'s current revision in detail.current_revision: check that the change still fits the task, then retry once with it.',
  {
    repository,
    task_id: { type: 'string' },
    operation: { type: 'string', enum: ['pause', 'cancel', 'retry', 'instructions', 'contract'] },
    instruction: { type: 'string', maxLength: 8000 },
    contract: contractSchema,
    expected_revision: { type: 'string' },
  },
  ['repository', 'task_id', 'operation', 'expected_revision'],
);

export const createProjectTaskTool = fn(
  'create_project_task',
  'Hand new work to the project team of one repository in scope. Give a clear request, goal, scope, acceptance criteria and endpoint; contract.endpoint is report (a written report), review (a formal GitHub review) or reviewable_pull_request (working code delivered as a pull request), and a development task must use reviewable_pull_request. When the request is about a specific PR, single Issue, branch or commit, pass target (for example {type:"pr",number:123} or {type:"branch",ref:"feat/x"}) so the workspace checks out that ref and prepares its context; when batching multiple closely related Issues into one cohesive PR, omit target and list all Issue numbers, requirements, and Closes #<N> links in request and contract. Set intent ("review" for a formal GitHub review, "test" to check out and run tests/diagnosis, "development" to make code changes and open a PR, or "report" for general analysis). The management service applies its revision check, idempotency and an auditable receipt: only a succeeded receipt proves the task exists.',
  {
    repository,
    request: { type: 'string', maxLength: 16000 },
    contract: taskCreationContractSchema,
    target: { type: 'object', properties: { type: { type: 'string', enum: ['issue', 'pr', 'branch', 'commit'] }, number: { type: 'integer', minimum: 1 }, ref: { type: 'string', maxLength: 256 } }, required: ['type'], additionalProperties: false },
    intent: { type: 'string', enum: ['report', 'development', 'review', 'test'] },
    writes: { type: 'array', items: { type: 'string', enum: ['pull_request', 'review', 'github', 'actions_rerun'] }, maxItems: 4 },
  },
  ['repository', 'request', 'contract'],
);

/**
 * Single-source schema-valid call examples for non-management group `platform_call` endpoints.
 * Consumed directly by `service-session.ts` for `describe` and validated exhaustively by unit tests.
 */
export const GROUP_PLATFORM_ENDPOINT_EXAMPLES: Readonly<Record<string, Json>> = {
  'github/write': { repository: 'owner/repo', method: 'POST', path: '/issues', key: 'file-bug-1', body: { title: 'Bug title', body: 'Details' } },
  'tasks/create': {
    repository: 'owner/repo',
    request: 'Fix issue #123 and add regression test.',
    intent: 'development',
    target: { type: 'issue', number: 123 },
    contract: { goal: 'Fix issue #123', scope: ['src/'], criteria: ['Tests pass'], endpoint: 'reviewable_pull_request' },
  },
  'tasks/manage': { repository: 'owner/repo', task_id: '<task_id>', operation: 'instructions', instruction: 'Also cover edge case X.', expected_revision: '<revision>' },
  'feishu/card': {
    card: { header: { title: 'Summary', template: 'blue' }, elements: [{ tag: 'markdown', content: '**Status**: ready' }] },
    fallback_text: 'Summary: ready',
  },
  'feishu/reply_target': { reply_to_message_id: '<message_id>', reply_in_thread: false },
  'feishu/send_message': { text: '已核对完 PR 检查状态，正在汇总结果。' },
  'feishu/schedules': { action: 'list' },
  'feishu/subscriptions': { action: 'list' },
  'feishu/script_assist': { action: 'describe_schema' },
  'feishu/personal_pr_merge': { repository: 'owner/repo', pr_number: 42 },
  'own_tasks/start': { title: 'Investigate CI failure', instruction: 'Inspect workflow logs and summarize root cause.' },
  'own_tasks/continue': { task_id: '<own_task_id>', instruction: 'Check the latest commit as well.' },
  'own_tasks/list': {},
  'own_tasks/read': { task_id: '<own_task_id>' },
  'own_tasks/manage': { task_id: '<own_task_id>', operation: 'cancel' },
  'media/import_resource': { resource_id: '<resource_id>', path: '/tmp/attachment.png' },
  'media/attach_resource': { resource_id: '<resource_id>' },
  'media/attach_workspace_file': { path: '/tmp/report.png' },
  'media/create_reply_file': { name: 'report.md', content: '# Summary' },
  'computer/checkout': { repository: 'owner/repo', destination: '/tmp/repo' },
  'feedback/submit': {
    title: 'Tool schema mismatch in group assistant',
    category: 'tool',
    context: 'Calling a platform endpoint from a bound Feishu group.',
    problem: 'The described schema did not match the accepted arguments.',
    suggestion: 'Align the endpoint schema and example with the runtime validator.',
  },
};

/**
 * Slim direct tool surface for Feishu group assistants (< 25 KB total serialized JSON Schema, #577):
 * - High-frequency lightweight read-only lookups, media inspection, assistant computer basics, web search/read,
 *   and `read_skill` / `read_tool_result` stay first-class so first-turn parallel read batching needs zero extra round trips.
 * - Heavy and lower-frequency platform capabilities (management queries/commands, github_write, task creation/mutations,
 *   Feishu cards/reply-targeting/progress/schedules/subscriptions/script-assist/PR-merge, own tasks, media import/attach,
 *   checkout_repository, and feedback) are unified behind `platform_call` with live permission-filtered `list`/`describe`/`call`.
 */
export const serviceTools = [
  readToolResult,
  fn('list_projects', 'List the repositories this group may use now, with full names, GitHub links, each project\'s capability_ceiling ("read", "comment", "issue", "develop" or "merge"), github_write (the tier this group may write there: its own tier capped by that ceiling), and its configured GitHub bot identity (bot_login, bot_actor_id). Every other repository tool takes one of these full names.', {}),
  fn(listChatMembers, 'List the members of this group: id (open_id, the stable identity) and display name when known, from a cache refreshed at most every 10 minutes. Names can be missing (for example external members) or shared by several people: tell people apart by id. query filters by name or id.',
    { query: { type: 'string', maxLength: 100 }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 } }),
  ...conversationHistoryTools,
  scoped('github_read'),
  scoped('github_search'),
  scoped('read_job_log'),
  scoped(LIST_OPEN_PULL_REQUESTS_TOOL_NAME),
  fn('list_project_tasks', 'List recent tasks of one repository in scope, newest first, with status and the revision needed to change them.',
    { repository, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 20 } }, ['repository']),
  fn('read_project_task', 'Read one task of a repository in scope: detail (default), logs, runs or events, with pagination.',
    { repository, task_id: { type: 'string' }, section: { type: 'string', enum: ['detail', 'logs', 'runs', 'events'] }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, ['repository', 'task_id']),
  ...assistantComputerTools,
  ...mediaViewTools,
  makeReadSkillTool(resolveServiceRoleSkills(undefined, null, groupAssistant, 'feishu')),
  webSearchTool,
  webReadTool,
  platformCallTool,
];

// Delegation reaches a project only through its Manager: create a task, find it again, change or cancel it as a whole.
// Every other tool is governed by a permission item of the binding's level (#849); the scope listing, progress messages
// (#435) and the role's own independent tasks need none (own tasks only lend the tools this turn already has).
// Tools that need the conversation's assistant computer (#457), including attachments moved to or from it.
export const computerTool = (name: string) => assistantComputerNames.includes(name) || computerMediaTools.has(name) || name === checkoutRepositoryName;
// Conversation timers (#851, #1206) are available to every bound group: any member may manage this group's timers,
// separate from project-level schedules and independent of GitHub write permissions.
// Web search (#1533) and web page reading share the binding's own switch; each also needs its deployment service, checked
// per turn. `platform_call` is offered to every group turn and dynamically enforces per-endpoint permissions on list/describe/call.
export const offered = (permissions: RolePermissions, name: string) =>
  name === PLATFORM_CALL_TOOL_NAME
  || name === webSearchName
  || name === webReadName
  || name === conversationScheduleName
  || name === conversationSubscriptionName
  || name === eventFilterScriptAssistName
  || name === 'list_projects'
  || name === listChatMembers
  || name === sendMessageName
  || name === readSkillName
  || name === feishuCardToolName
  || name === replyTargetToolName
  || name === SUBMIT_FEEDBACK_TOOL_NAME
  || name === PREPARE_PERSONAL_PR_MERGE_TOOL_NAME
  || ownTaskNames.includes(name)
  || (name === LIST_OPEN_PULL_REQUESTS_TOOL_NAME
    ? githubReadScopes(permissions).includes('pull_requests')
    : name === checkoutRepositoryName
      ? githubReadScopes(permissions).includes('contents')
      : mediaTools.some(t => t.function.name === name)
        ? !mediaPermission(name) || permitsTool(permissions, mediaPermission(name)!)
        : permitsTool(permissions, computerPermission(name)));
