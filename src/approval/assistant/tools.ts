import { authorize, type ActorContext } from '../../identity/authorization.js';
import { fail, type Json } from '../../core/security.js';
import type { Store } from '../../storage/database.js';
import { applyPolicyProposal, listProposals, proposePolicyChange, readProposal, rejectPolicyProposal } from './proposal.js';
import { loadReplayPullRequests, type ReplayBudget, type ReplayClassify, type ReplayPullRequest } from './replay.js';
import type { GateClassifierCall } from '../gate/model.js';

/**
 * The management assistant's tool for the approval policy's change proposals (#46). The assistant drafts a change from
 * an administrator's instruction, shows the difference and the replay, and applies a proposal only when the
 * administrator's own message asks for it in the fixed phrase. Every step runs as the administrator, under the grant to
 * configure the repository; whether a change goes live is never the model's to decide.
 */

export const approvalProposalName = 'approval_policy_proposal';

/** What a test may stand in for: the model calls and the pull requests to replay. */
export interface ProposalToolDeps {
  draft?: GateClassifierCall;
  classify?: ReplayClassify;
  pulls?: (budget: ReplayBudget) => Promise<ReplayPullRequest[]>;
}

/** The message that applies proposal number N: the phrase, and nothing else around it but spaces or a final mark. */
const APPLY_MESSAGE = /^\s*(?:应用提案|apply\s+proposal)\s*#?\s*(\d+)\s*[.!。！]?\s*$/i;
/** What the administrator is told to reply to apply a proposal. */
export const applyMessage = (proposalNumber: number): string => `应用提案 #${proposalNumber}`;

export const approvalProposalTool = {
  type: 'function',
  function: {
    name: approvalProposalName,
    description: [
      'Change a repository\'s approval policy in reviewed steps, as the administrator who is talking to you.',
      'draft turns the administrator\'s instruction into a proposal: the risk types it would change and a replay of past',
      'pull requests under the current and the proposed policy. Show the difference and the replay before anything else;',
      'the policy itself does not change. apply puts a pending proposal into effect, and only after the administrator',
      'replied with the fixed phrase the draft told them; never apply on your own judgement. reject drops a pending',
      'proposal. list reads the repository\'s proposals.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['operation', 'project_id'],
      properties: {
        operation: { type: 'string', enum: ['list', 'draft', 'apply', 'reject'] },
        project_id: { type: 'string', description: 'The repository\'s project id, as list_projects reports it.' },
        instruction: { type: 'string', minLength: 1, maxLength: 2000, description: 'For draft: the administrator\'s instruction, as they worded it.' },
        proposal_id: { type: 'string', description: 'For apply and reject: the id of the proposal.' },
      },
    },
  },
};

type ProposalOperation = 'list' | 'draft' | 'apply' | 'reject';
interface ProposalToolArguments { operation: ProposalOperation; project_id: string; instruction?: unknown; proposal_id?: string }

const operations: readonly ProposalOperation[] = ['list', 'draft', 'apply', 'reject'];

function toolArguments(raw: unknown): ProposalToolArguments {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const invalid = (): never => fail(400, 'invalid_tool_arguments');
  if (Object.keys(value).some(key => !['operation', 'project_id', 'instruction', 'proposal_id'].includes(key))) return invalid();
  const { operation, project_id: projectId, instruction, proposal_id: proposalId } = value;
  if (!operations.includes(operation as ProposalOperation)) return invalid();
  if (typeof projectId !== 'string' || !projectId.trim()) return invalid();
  if (operation === 'draft') {
    if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 2000 || proposalId !== undefined) return invalid();
  } else if (instruction !== undefined) return invalid();
  if (operation === 'apply' || operation === 'reject') {
    if (typeof proposalId !== 'string' || !/^[a-f0-9]{48}$/.test(proposalId)) return invalid();
  } else if (proposalId !== undefined) return invalid();
  return { operation: operation as ProposalOperation, project_id: projectId.trim(), instruction, proposal_id: proposalId };
}

/** Whether `message` is the administrator asking, in the fixed phrase, for exactly this proposal. */
export function appliesProposal(message: string, proposalNumber: number): boolean {
  const match = APPLY_MESSAGE.exec(message);
  return !!match && Number(match[1]) === proposalNumber;
}

/**
 * Runs one operation for the administrator behind `actor`. Offered in a console conversation only; the administrator's
 * grant to configure the repository is checked on every step, when it runs.
 */
export async function invokeApprovalProposalTool(
  store: Store,
  actor: ActorContext,
  raw: unknown,
  /** The text the administrator wrote in this turn. */
  userMessage: string,
  deps: ProposalToolDeps = {},
): Promise<Json> {
  const args = toolArguments(raw);
  const repositoryId = args.project_id;
  if (actor.channel !== 'web') return fail(403, 'console_only');
  authorize(actor, 'config.write', { project_id: repositoryId });
  if (!store.directory.project(repositoryId)) return fail(404, 'repository_not_found');
  const acting = { repositoryId, actorId: actor.principal_id };
  switch (args.operation) {
    case 'list':
      return { repository_id: repositoryId, proposals: await listProposals(store, repositoryId) } as unknown as Json;
    case 'draft':
      return await proposePolicyChange(store, {
        store,
        ...acting,
        instruction: args.instruction,
        source: 'console_assistant',
        pulls: deps.pulls ?? (budget => loadReplayPullRequests(store, repositoryId, budget)),
        draft: deps.draft,
        classify: deps.classify,
      }) as unknown as Json;
    case 'apply': {
      const proposal = await readProposal(store, repositoryId, args.proposal_id!);
      if (!proposal) return fail(404, 'approval_policy_proposal_not_found');
      // Only the administrator's own message applies a proposal, and only for the proposal it names. What the assistant
      // says, or wrote, never counts.
      if (!appliesProposal(userMessage, proposal.proposal_number)) {
        return fail(409, 'approval_policy_proposal_confirmation_required', undefined, {
          proposal_number: proposal.proposal_number,
          reply: applyMessage(proposal.proposal_number),
        });
      }
      return await applyPolicyProposal(store, { ...acting, id: proposal.id }) as unknown as Json;
    }
    case 'reject':
      return await rejectPolicyProposal(store, { ...acting, id: args.proposal_id! }) as unknown as Json;
  }
}
