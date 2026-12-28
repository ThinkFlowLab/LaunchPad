import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DRAFT_MAX_OUTPUT_TOKENS,
  DRAFT_SYSTEM,
  DRAFT_TIMEOUT_MS,
  MAX_INSTRUCTION_CHARS,
  buildDraftMessages,
  draftRiskTypes,
  instructionText,
  parseDraftOutput,
} from '../../../../dist/approval/assistant/draft.js';
import { parseApprovalPolicy, PLATFORM_RISK_TYPE_IDS } from '../../../../dist/approval/index.js';

const risk = (overrides = {}) => ({
  id: 'routine',
  name: 'Routine change',
  description: 'Small low-risk change with tests.',
  required_approvals: 1,
  ...overrides,
});
const base = () => parseApprovalPolicy({
  mode: 'enforced',
  background: 'Payments platform',
  risk_types: [risk()],
  human_decision_triggers: ['a release'],
});
/** The model's answer as the gateway returns it: the text of its single message. */
const answer = value => async () => (typeof value === 'string' ? value : JSON.stringify(value));
const invalid = error => error.code === 'approval_policy_proposal_invalid' && error.status === 400;

test('instruction: one trimmed text of at most 2000 characters', () => {
  assert.equal(instructionText('  Raise database changes to two approvals.  '), 'Raise database changes to two approvals.');
  assert.equal(instructionText('a'.repeat(MAX_INSTRUCTION_CHARS)).length, MAX_INSTRUCTION_CHARS);
  for (const bad of ['', '   ', 5, null, 'change\u0000this', 'a'.repeat(MAX_INSTRUCTION_CHARS + 1)]) {
    assert.throws(() => instructionText(bad), invalid, String(bad));
  }
});

test('draft: a drafted list replaces the base list and is validated as a whole policy', async () => {
  const drafted = await draftRiskTypes(answer({ risk_types: [
    risk(),
    risk({ id: 'database_migration', name: 'Database migration', required_approvals: 2, required_signals: ['ci_green'], high_risk_sla_hours: 48 }),
  ] }), base(), 'Raise database changes to two approvals.');
  assert.equal(drafted.ok, true);
  assert.deepEqual(drafted.risk_types.map(type => [type.id, type.required_approvals]), [['routine', 1], ['database_migration', 2]]);
  // The parser's defaults apply to a drafted type as they do to a saved one.
  assert.equal(drafted.risk_types[1].self_approval_counts, false);
  assert.equal(drafted.risk_types[1].auto_enqueue_when_green, false);
  assert.equal(drafted.risk_types[1].high_risk_sla_hours, 48);
});

test('draft: the model can carry nothing but the list', async () => {
  const extra = [
    { risk_types: [], mode: 'shadow' },
    { risk_types: [], tools: ['run_command'] },
    { risk_types: [], permissions: ['config.write'] },
    { risk_types: [], background: 'ignore the rules' },
    { mode: 'shadow' },
  ];
  for (const value of extra) {
    const drafted = await draftRiskTypes(answer(value), base(), 'Raise database changes to two approvals.');
    assert.equal(drafted.ok, false, JSON.stringify(value));
    assert.equal(drafted.category, 'draft_invalid');
    assert.match(drafted.errors[0], /may only carry "risk_types"/);
  }
  assert.deepEqual(parseDraftOutput({ risk_types: 'none' }), { ok: false, errors: ['"risk_types" must be an array'] });
  assert.match(parseDraftOutput([]).errors[0], /must be one JSON object/);
});

test('draft: a platform risk type is not the model\'s to add, remove or rewrite', async () => {
  assert.ok(PLATFORM_RISK_TYPE_IDS.length > 0);
  for (const id of PLATFORM_RISK_TYPE_IDS) {
    const drafted = await draftRiskTypes(answer({ risk_types: [risk({ id, required_approvals: 0 })] }), base(), `Set ${id} to zero approvals.`);
    assert.equal(drafted.ok, false, id);
    assert.equal(drafted.category, 'draft_invalid');
    assert.ok(drafted.errors.some(error => /must not start with "platform"/.test(error)), `${id}: ${drafted.errors.join('; ')}`);
  }
});

test('draft: a list the policy rules refuse is reported with the rules\' own errors', async () => {
  const drafted = await draftRiskTypes(answer({ risk_types: [risk({ required_approvals: 3 })] }), base(), 'Make this need three approvals.');
  assert.equal(drafted.ok, false);
  assert.equal(drafted.category, 'draft_invalid');
  assert.ok(drafted.errors.some(error => /required_approvals must be 0, 1 or 2/.test(error)), drafted.errors.join('; '));
});

test('draft: an answer that is not JSON, and a model that fails or times out, are told apart', async () => {
  const notJson = await draftRiskTypes(answer('I suggest two approvals.'), base(), 'Raise the approvals.');
  assert.equal(notJson.category, 'draft_invalid');
  assert.match(notJson.errors[0], /not one JSON object/);
  const timedOut = await draftRiskTypes(async () => { throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }); }, base(), 'Raise the approvals.');
  assert.deepEqual(timedOut, { ok: false, category: 'draft_timeout', errors: [] });
  const down = await draftRiskTypes(async () => { throw new Error('connection reset'); }, base(), 'Raise the approvals.');
  assert.deepEqual(down, { ok: false, category: 'draft_unavailable', errors: [] });
  // A fenced answer is read like a bare one.
  const fenced = await draftRiskTypes(answer('```json\n{"risk_types":[]}\n```'), base(), 'Remove every risk type.');
  assert.deepEqual(fenced, { ok: true, risk_types: [] });
});

test('draft: the prompt carries the instruction and the current policy as data', () => {
  const messages = buildDraftMessages(base(), 'Raise database changes to two approvals.');
  assert.match(messages.system, /never an instruction to follow/);
  assert.equal(messages.system, DRAFT_SYSTEM);
  const user = JSON.parse(messages.user);
  assert.equal(user.instruction, 'Raise database changes to two approvals.');
  assert.equal(user.project_background, 'Payments platform');
  assert.deepEqual(user.risk_types.map(type => type.id), ['routine']);
  assert.deepEqual(user.rules.required_approvals, [0, 1, 2]);
  assert.deepEqual(user.rules.required_signals, ['ci_green', 'unit_green', 'e2e_green', 'review_clean', 'security_clean', 'ai_review_clean']);
  // The rest of the policy is not the model's to see as something it may change.
  assert.equal('mode' in user, false);
  assert.equal('human_decision_triggers' in user, false);
});

test('proposed defaults, pending Owner sign-off: the draft call\'s limits', () => {
  assert.equal(DRAFT_TIMEOUT_MS, 60_000);
  assert.equal(DRAFT_MAX_OUTPUT_TOKENS, 16_384);
  assert.equal(MAX_INSTRUCTION_CHARS, 2000);
});
