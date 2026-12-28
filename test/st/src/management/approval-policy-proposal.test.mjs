// The management assistant's tool for change proposals of the approval policy (#46). It is offered in a console
// conversation only, runs as the administrator's own grant to configure the repository, and applies a proposal only when
// the administrator's own message is the fixed phrase naming that proposal: what the model decides never counts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { identityFixture } from '../../../fixtures/identity-fixture.mjs';
import { provider as scripted, call, person, say, assistantModel } from '../../../fixtures/onboarding-fixture.mjs';
import { proposePolicyChange } from '../../../../dist/approval/assistant/proposal.js';
import { appliesProposal, invokeApprovalProposalTool } from '../../../../dist/approval/assistant/tools.js';
import { serviceTools } from '../../../../dist/channels/service-tool-catalog.js';

const REPO = '101';
const TOOL = 'approval_policy_proposal';
const POLICY = `/api/repositories/${REPO}/approval-policy`;
const reply = content => ({ role: 'assistant', content });

const risk = (id, overrides = {}) => ({
  id, name: id[0].toUpperCase() + id.slice(1), description: `A ${id} change.`, required_approvals: 1, ...overrides,
});
const candidate = [
  risk('docs', { required_approvals: 0, required_signals: ['ci_green'], auto_enqueue_when_green: true }),
  risk('routine'),
  risk('database', { required_approvals: 2 }),
];
// A model that drafts the candidate, and classifies every pull request as a routine change.
const fakes = {
  draft: async () => JSON.stringify({ risk_types: candidate }),
  classify: async () => JSON.stringify({ matched_risk_type_ids: ['routine'] }),
  pulls: async () => [{ pr_number: 7, title: 'Change 7', files: ['src/a.ts'], reverted_by_pr_number: null, merged_at: '2026-12-01T00:00:00.000Z' }],
};

test('the assistant applies a policy proposal only on the administrator\'s own phrase, under the administrator\'s own grant', async (t) => {
  const f = await identityFixture(t, { github: true }), { admin } = f;
  const store = f.h.store;
  // What the model was offered, and what it answers in the current turn: one script per turn, indexed by the provider
  // by the number of assistant messages the request already holds.
  const offered = [];
  let script = [];
  const model = await scripted(t, (context, body) => {
    offered.push((body.tools ?? []).some(tool => tool.function.name === TOOL));
    return script.length ? script : [reply('…')];
  });
  await assistantModel(f, model);

  const requester = await person(f, 42, 'admin');
  const otherAdministrator = await person(f, 44, 'admin');
  const reader = await person(f, 45, 'read');
  // The tool is offered in the repository administrators' conversation only, never in a platform-wide one.
  const conversationOf = async (who) => (await who('/api/management/conversations', 'POST', { scope: 'project:' + REPO })).value.conversation.id;
  const conversation = await conversationOf(requester);

  // The policy every proposal is drafted against.
  const base = { mode: 'enforced', background: 'Payments platform', risk_types: candidate.slice(0, 2) };
  assert.ok([200, 201].includes((await requester(POLICY, 'PUT', { document: base })).status));
  const policy = async () => {
    const current = (await admin(POLICY)).value;
    return { revision: current.active_revision, risk_types: current.policy.risk_types.map(type => type.id) };
  };
  const saved = { revision: 1, risk_types: ['docs', 'routine'] };
  assert.deepEqual(await policy(), saved);
  // A pending proposal, as a draft by the assistant leaves it.
  const propose = () => proposePolicyChange(store, {
    store, repositoryId: REPO, actorId: requester.principal, instruction: 'Database changes need two approvals.',
    source: 'console_assistant', pulls: fakes.pulls, draft: fakes.draft, classify: fakes.classify,
  });
  // The history is the conversation's; a turn's own part starts at its last `running` event.
  const own = history => history.events.slice(history.events.findLastIndex(event => event.type === 'running'));
  const results = history => own(history).filter(event => event.type === 'tool_result' && event.data.name === TOOL).map(event => event.data.result);
  const errors = history => own(history).filter(event => event.type === 'tool_error' && event.data.name === TOOL).map(event => event.data.error);
  const run = async (who, where, content) => {
    const turn = await say(who, where, content);
    assert.equal(turn.history.messages[0].state, 'completed', `${content}: ${turn.history.messages[0].error}`);
    return turn.history;
  };
  const changed = { revision: 2, risk_types: ['docs', 'routine', 'database'] };

  // The tool is offered in a console conversation, and the administrator's own phrase applies the proposal it names.
  const first = await propose();
  assert.equal(first.proposal_number, 1);
  script = [call(0, [TOOL, { operation: 'apply', project_id: REPO, proposal_id: first.id }]), reply('已应用。')];
  const applied = await run(requester, conversation, '应用提案 #1');
  assert.deepEqual([...new Set(offered)], [true], 'the tool is offered in a console conversation');
  assert.deepEqual(results(applied).map(p => [p.state, p.applied_revision, p.decided_by]), [['applied', 2, requester.principal]]);
  assert.deepEqual(await policy(), changed);

  // The model's judgement applies nothing: without the administrator's phrase the call is refused, and the turn goes on.
  const second = await propose();
  assert.equal(second.proposal_number, 2);
  script = [call(0, [TOOL, { operation: 'apply', project_id: REPO, proposal_id: second.id }]), reply('请回复「应用提案 #2」确认。')];
  const unconfirmed = await run(requester, conversation, '听起来不错');
  assert.deepEqual(errors(unconfirmed), ['approval_policy_proposal_confirmation_required']);
  assert.deepEqual(await policy(), changed);
  // A phrase that names another proposal does not apply this one.
  script = [call(0, [TOOL, { operation: 'apply', project_id: REPO, proposal_id: second.id }]), reply('这是另一条提案。')];
  assert.deepEqual(errors(await run(requester, conversation, '应用提案 #1')), ['approval_policy_proposal_confirmation_required']);
  assert.deepEqual(await policy(), changed);

  // Whoever holds the grant may confirm, not only whoever asked; the decision records who did.
  script = [call(0, [TOOL, { operation: 'apply', project_id: REPO, proposal_id: second.id }]), reply('已应用。')];
  const confirmed = await run(otherAdministrator, await conversationOf(otherAdministrator), '应用提案 #2');
  assert.deepEqual(results(confirmed).map(p => [p.state, p.applied_revision, p.decided_by]), [['applied', 3, otherAdministrator.principal]]);
  const twice = { revision: 3, risk_types: ['docs', 'routine', 'database'] };
  assert.deepEqual(await policy(), twice);

  // Without the grant to configure the repository, the phrase applies nothing.
  const third = await propose();
  script = [call(0, [TOOL, { operation: 'apply', project_id: REPO, proposal_id: third.id }]), reply('您没有配置这个仓库的权限。')];
  const denied = await run(reader, await conversationOf(reader), '应用提案 #3');
  assert.deepEqual(errors(denied), ['capability_forbidden']);
  assert.deepEqual(await policy(), twice);

  // Rejecting changes no policy, and listing reads the proposals, newest first.
  script = [
    call(0, [TOOL, { operation: 'reject', project_id: REPO, proposal_id: third.id }]),
    call(1, [TOOL, { operation: 'list', project_id: REPO }]),
    reply('已拒绝。'),
  ];
  const rejected = await run(requester, conversation, '这条提案不要了');
  assert.deepEqual(results(rejected).map(result => result.state ?? result.proposals.map(p => p.state).join()), [
    'rejected', 'rejected,applied,applied',
  ]);
  assert.deepEqual(await policy(), twice);

  // A project without a model drafts nothing: the tool answers with the reason and the turn goes on.
  script = [call(0, [TOOL, { operation: 'draft', project_id: REPO, instruction: 'Database changes need two approvals.' }]), reply('这个项目还没有配置模型。')];
  const noModel = await run(requester, conversation, '把数据库改动的审批提高到两人');
  assert.deepEqual(errors(noModel), ['approval_policy_proposal_failed']);
  assert.deepEqual(await policy(), twice);
  assert.equal((await requester(`/api/repositories/${REPO}/approval-policy/proposals`)).value.proposals.length, 3);

  // The grant to configure the repository withdrawn before the phrase is used leaves it powerless: the grant is read
  // again when the proposal is applied. The administrator keeps reading the repository, so the assistant still runs.
  const withdrawn = await propose();
  f.state.collaborators = f.state.collaborators.map(collaborator => collaborator.id === 42 ? { ...collaborator, role_name: 'read' } : collaborator);
  await f.identity.syncMemberCache({ checkAll: true, bypassBacklog: true });
  script = [call(0, [TOOL, { operation: 'apply', project_id: REPO, proposal_id: withdrawn.id }]), reply('您已经没有配置这个仓库的权限。')];
  const revoked = await run(requester, conversation, `应用提案 #${withdrawn.proposal_number}`);
  assert.deepEqual(errors(revoked), ['capability_forbidden']);
  assert.deepEqual(await policy(), twice);
  assert.equal(withdrawn.state, 'pending');

  // Outside a console conversation the tool is not there, and malformed arguments run nothing.
  const refusal = async (actor, args, message = '') => {
    try { await invokeApprovalProposalTool(store, actor, args, message); } catch (error) { return error.code; }
    return assert.fail('expected a refusal');
  };
  assert.equal(await refusal({ channel: 'im', principal_id: requester.principal }, { operation: 'list', project_id: REPO }), 'console_only');
  // A chat's service role does not have the tool either, so a group chat message can never reach it.
  assert.ok(!serviceTools.some(tool => tool.function.name === TOOL));
  assert.equal(await refusal({ channel: 'web', principal_id: requester.principal }, { operation: 'apply', project_id: REPO }), 'invalid_tool_arguments');
  assert.equal(await refusal({ channel: 'web', principal_id: requester.principal }, { operation: 'apply', project_id: REPO, proposal_id: 'f'.repeat(48), extra: true }), 'invalid_tool_arguments');

  // The phrase is the whole message, for exactly the proposal it names.
  assert.equal(appliesProposal('应用提案 #2', 2), true);
  assert.equal(appliesProposal(' Apply Proposal 2. ', 2), true);
  for (const message of ['应用提案 #1', '应用提案 #2 吧', '请应用提案 #2', '我同意', '应用提案 #2，再拒绝 #3', '应用提案']) {
    assert.equal(appliesProposal(message, 2), false, message);
  }
});
