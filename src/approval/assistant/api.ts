import { repository, type Actor } from '../../app/auth.js';
import { fail, fields, type Json } from '../../core/security.js';
import { requireProjectConfigWrite } from '../../projects/service.js';
import type { Store } from '../../storage/database.js';
import { applyPolicyProposal, listProposals, proposePolicyChange, readProposal, rejectPolicyProposal, type PolicyChangeProposal } from './proposal.js';
import { loadReplayPullRequests, type ReplayBudget, type ReplayPullRequest } from './replay.js';
import type { GateClassifierCall } from '../gate/model.js';
import type { ReplayClassify } from './replay.js';

/**
 * Console API of the approval policy's change proposals (#46): an administrator who may save the policy asks for a
 * proposal from an instruction, reads the drafted change and its replay, then applies or rejects it. Applying goes
 * through the validation of a saved policy, and nothing here changes the policy without an explicit apply.
 */

const PROPOSAL_ID = '[a-f0-9]{48}';

/** What a test may stand in for: the model calls and the pull requests to replay. */
export interface ProposalApiDeps {
  draft?: GateClassifierCall;
  classify?: ReplayClassify;
  pulls?: (budget: ReplayBudget) => Promise<ReplayPullRequest[]>;
}

const presentation = (proposal: PolicyChangeProposal): Json => ({ ...proposal }) as unknown as Json;

export async function approvalProposalApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
  deps: ProposalApiDeps = {},
): Promise<Json | undefined> {
  const match = new RegExp(`^/api/repositories/([^/]+)/approval-policy/proposals(?:/(${PROPOSAL_ID})(/(?:apply|reject))?)?$`).exec(url.pathname);
  if (!match) return undefined;
  const id = match[1]!;
  const proposalId = match[2];
  const action = match[3];
  repository(store, user, id);
  const actorId = user.context?.principal_id ?? user.id;

  if (!proposalId && method === 'POST') {
    requireProjectConfigWrite(user, id);
    fields(input, ['instruction']);
    const proposal = await proposePolicyChange(store, {
      store,
      repositoryId: id,
      actorId,
      instruction: input.instruction,
      source: 'console_api',
      pulls: deps.pulls ?? (budget => loadReplayPullRequests(store, id, budget)),
      draft: deps.draft,
      classify: deps.classify,
    });
    return presentation(proposal);
  }

  if (!proposalId && method === 'GET') {
    return { repository_id: id, proposals: (await listProposals(store, id)).map(presentation) };
  }

  if (proposalId && !action && method === 'GET') {
    const proposal = await readProposal(store, id, proposalId);
    if (!proposal) return fail(404, 'approval_policy_proposal_not_found');
    return presentation(proposal);
  }

  if (proposalId && action === '/apply' && method === 'POST') {
    requireProjectConfigWrite(user, id);
    fields(input, []);
    return presentation(await applyPolicyProposal(store, { repositoryId: id, id: proposalId, actorId }));
  }

  if (proposalId && action === '/reject' && method === 'POST') {
    requireProjectConfigWrite(user, id);
    fields(input, []);
    return presentation(await rejectPolicyProposal(store, { repositoryId: id, id: proposalId, actorId }));
  }

  return fail(405, 'method_not_allowed');
}
