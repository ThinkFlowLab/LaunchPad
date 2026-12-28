import { repository, type Actor } from '../../app/auth.js';
import { fail, fields, HttpError, type Json } from '../../core/security.js';
import { requireProjectConfigWrite } from '../../projects/service.js';
import type { Store } from '../../storage/database.js';
import { applyProposal, generateProposal, listProposals, readProposal, rejectProposal, type PolicyChangeProposal } from './proposal.js';
import { loadReplayPullRequests, type ReplayPullRequest } from './replay.js';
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
  pulls?: () => Promise<ReplayPullRequest[]>;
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
  const audit = (action: string, resource: string) => store.audit(user.id, action, resource, id);

  if (!proposalId && method === 'POST') {
    requireProjectConfigWrite(user, id);
    fields(input, ['instruction']);
    try {
      const proposal = await generateProposal({
        store,
        repositoryId: id,
        actorId,
        instruction: input.instruction,
        source: 'console_api',
        pulls: deps.pulls ?? (() => loadReplayPullRequests(store, id)),
        draft: deps.draft,
        classify: deps.classify,
      });
      audit('repository.approval_policy.proposal.created', `${id}#${proposal.proposal_number}`);
      return presentation(proposal);
    } catch (error) {
      const detail = error instanceof HttpError ? (error.detail ?? undefined) as { proposal_number?: number } | undefined : undefined;
      if (detail?.proposal_number !== undefined) audit('repository.approval_policy.proposal.failed', `${id}#${detail.proposal_number}`);
      throw error;
    }
  }

  if (!proposalId && method === 'GET') {
    const proposals = await listProposals(store, id);
    return { repository_id: id, proposals: proposals.map(presentation) };
  }

  if (proposalId && !action && method === 'GET') {
    const proposal = await readProposal(store, id, proposalId);
    if (!proposal) return fail(404, 'approval_policy_proposal_not_found');
    return presentation(proposal);
  }

  if (proposalId && action === '/apply' && method === 'POST') {
    requireProjectConfigWrite(user, id);
    fields(input, []);
    try {
      const proposal = await applyProposal(store, { repositoryId: id, id: proposalId, actorId });
      audit('repository.approval_policy.proposal.applied', `${id}#${proposal.proposal_number}->${proposal.applied_revision}`);
      // The revision an application appends is a saved revision like any other.
      audit('repository.approval_policy.updated', `${id}#${proposal.applied_revision}`);
      return presentation(proposal);
    } catch (error) {
      // A proposal this attempt failed, or found out of time, is recorded against the administrator who tried.
      const detail = error instanceof HttpError ? (error.detail ?? undefined) as { proposal_number?: number; refusal?: string } | undefined : undefined;
      if (detail?.proposal_number !== undefined) {
        audit(`repository.approval_policy.proposal.${detail.refusal === 'expired' ? 'expired' : 'failed'}`, `${id}#${detail.proposal_number}`);
      }
      throw error;
    }
  }

  if (proposalId && action === '/reject' && method === 'POST') {
    requireProjectConfigWrite(user, id);
    fields(input, []);
    const proposal = await rejectProposal(store, { repositoryId: id, id: proposalId, actorId });
    audit('repository.approval_policy.proposal.rejected', `${id}#${proposal.proposal_number}`);
    return presentation(proposal);
  }

  return fail(405, 'method_not_allowed');
}
