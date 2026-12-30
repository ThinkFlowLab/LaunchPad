import { readToolResult } from '../agent/tool-results.js';
import type { Json } from '../core/security.js';
import { listOpenPullRequestsTool, repositoryTools } from '../agent/exploration.js';
import { LIST_OPEN_PULL_REQUESTS_TOOL_NAME } from '../github/open-prs.js';
import {
  PREPARE_PERSONAL_PR_MERGE_TOOL_NAME,
  preparePersonalPrMergeTool,
} from '../personal-delegates/feishu-merge.js';
import { conversationHistoryTools } from '../roles/conversation.js';
import { permitsTool, githubReadScopes, type RolePermissions } from '../roles/permissions.js';
import { scopedGithubWriteTool } from '../github/write-tools.js';
import { groupAssistant } from '../service-roles/roles.js';
import { assistantComputerNames, assistantComputerTools, computerPermission } from '../service-roles/assistant-computers.js';
import { checkoutRepositoryName, checkoutRepositoryTool } from '../service-roles/checkout.js';
import { managementTools, contractSchema, taskCreationContractSchema } from '../management/catalog.js';
import { ownTaskNames, ownTaskTools } from '../service-roles/own-tasks.js';
import { webSearchName, webSearchTool } from '../service-roles/web-search.js';
import { webReadName, webReadTool } from '../service-roles/web-read.js';
import { computerMediaTools, mediaTools, mediaPermission } from './media.js';
import { sendMessageName, sendMessageTool } from '../service-roles/stage-messages.js';
import { conversationScheduleName, conversationScheduleTool } from './schedules.js';
import { conversationSubscriptionName, eventFilterScriptAssistName, eventFilterScriptAssistTool, groupConversationSubscriptionTool } from './event-catalog.js';
import { makeReadSkillTool, readSkillName, resolveServiceRoleSkills } from '../service-roles/skills.js';
import { feishuCardTool, feishuCardToolName } from './cards.js';
import { replyTargetTool, replyTargetToolName } from './reply-target.js';
import { SUBMIT_FEEDBACK_TOOL_NAME, submitFeedbackTool } from '../feedback/tool.js';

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
export const serviceTools = [readToolResult,
  fn('list_projects', 'List the repositories this group may use now, with full names, GitHub links, each project\'s capability_ceiling ("read", "comment", "issue", "develop" or "merge"), github_write (the tier this group may write there: its own tier capped by that ceiling), and its configured GitHub bot identity (bot_login, bot_actor_id). Every other repository tool takes one of these full names.', {}),
  fn(listChatMembers, 'List the members of this group: id (open_id, the stable identity) and display name when known, from a cache refreshed at most every 10 minutes. Names can be missing (for example external members) or shared by several people: tell people apart by id. query filters by name or id.',
    { query: { type: 'string', maxLength: 100 }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 } }),
  ...conversationHistoryTools,
  scoped('github_read'), scoped('github_search'), scoped('read_job_log'), scoped(LIST_OPEN_PULL_REQUESTS_TOOL_NAME), scopedGithubWriteTool, preparePersonalPrMergeTool,
  fn('list_project_tasks', 'List recent tasks of one repository in scope, newest first, with status and the revision needed to change them.',
    { repository, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 20 } }, ['repository']),
  fn('read_project_task', 'Read one task of a repository in scope: detail (default), logs, runs or events, with pagination.',
    { repository, task_id: { type: 'string' }, section: { type: 'string', enum: ['detail', 'logs', 'runs', 'events'] }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, ['repository', 'task_id']),
  fn('manage_project_task', 'Change a task of a repository in scope through the management service, after reading its current revision: add an instruction for the task (instructions), change its goal, scope or acceptance criteria (contract), cancel, pause or retry it. Which operations you may use depends on your permissions; you never direct a single role. The receipt alone proves the effect. A management_revision_conflict refusal carries the task\'s current revision in detail.current_revision: check that the change still fits the task, then retry once with it.',
    { repository, task_id: { type: 'string' }, operation: { type: 'string', enum: ['pause', 'cancel', 'retry', 'instructions', 'contract'] }, instruction: { type: 'string', maxLength: 8000 },
      contract: contractSchema, expected_revision: { type: 'string' } },
    ['repository', 'task_id', 'operation', 'expected_revision']),
  fn('create_project_task', 'Hand new work to the project team of one repository in scope. Give a clear request, goal, scope, acceptance criteria and endpoint; contract.endpoint is report (a written report), review (a formal GitHub review) or reviewable_pull_request (working code delivered as a pull request), and a development task must use reviewable_pull_request. When the request is about a specific PR, single Issue, branch or commit, pass target (for example {type:"pr",number:123} or {type:"branch",ref:"feat/x"}) so the workspace checks out that ref and prepares its context; when batching multiple closely related Issues into one cohesive PR, omit target and list all Issue numbers, requirements, and Closes #<N> links in request and contract. Set intent ("review" for a formal GitHub review, "test" to check out and run tests/diagnosis, "development" to make code changes and open a PR, or "report" for general analysis). The management service applies its revision check, idempotency and an auditable receipt: only a succeeded receipt proves the task exists.',
    { repository, request: { type: 'string', maxLength: 16000 }, contract: taskCreationContractSchema,
      target: { type: 'object', properties: { type: { type: 'string', enum: ['issue', 'pr', 'branch', 'commit'] }, number: { type: 'integer', minimum: 1 }, ref: { type: 'string', maxLength: 256 } }, required: ['type'], additionalProperties: false },
      intent: { type: 'string', enum: ['report', 'development', 'review', 'test'] },
      writes: { type: 'array', items: { type: 'string', enum: ['pull_request', 'review', 'github', 'actions_rerun'] }, maxItems: 4 } }, ['repository', 'request', 'contract']),
  ...ownTaskTools, ...assistantComputerTools, checkoutRepositoryTool, ...managementTools, ...mediaTools, sendMessageTool, conversationScheduleTool, groupConversationSubscriptionTool, eventFilterScriptAssistTool,
  makeReadSkillTool(resolveServiceRoleSkills(undefined, null, groupAssistant, 'feishu')), feishuCardTool, replyTargetTool, submitFeedbackTool, webSearchTool, webReadTool,
];
// Delegation reaches a project only through its Manager: create a task, find it again, change or cancel it as a whole.
// Every other tool is governed by a permission item of the binding's level (#849); the scope listing, progress messages
// (#435) and the role's own independent tasks need none (own tasks only lend the tools this turn already has).
// Tools that need the conversation's assistant computer (#457), including attachments moved to or from it.
export const computerTool = (name: string) => assistantComputerNames.includes(name) || computerMediaTools.has(name) || name === checkoutRepositoryName;
// Conversation timers (#851, #1206) are available to every bound group: any member may manage this group's timers,
// separate from project-level schedules and independent of GitHub write permissions.
// Web search (#1533) and web page reading share the binding's own switch; each also needs its deployment service, checked
// per turn.
export const offered = (permissions: RolePermissions, name: string) => name === webSearchName || name === webReadName || name === conversationScheduleName || name === conversationSubscriptionName || name === eventFilterScriptAssistName || name === 'list_projects' || name === listChatMembers || name === sendMessageName || name === readSkillName || name === feishuCardToolName || name === replyTargetToolName || name === SUBMIT_FEEDBACK_TOOL_NAME || name === PREPARE_PERSONAL_PR_MERGE_TOOL_NAME || ownTaskNames.includes(name) || (name === LIST_OPEN_PULL_REQUESTS_TOOL_NAME ? githubReadScopes(permissions).includes('pull_requests') : name === checkoutRepositoryName ? githubReadScopes(permissions).includes('contents') : mediaTools.some(t=>t.function.name===name) ? !mediaPermission(name)||permitsTool(permissions,mediaPermission(name)!) : permitsTool(permissions, computerPermission(name)));
