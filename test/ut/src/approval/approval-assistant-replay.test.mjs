import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REPLAY_CONCURRENCY,
  REPLAY_LIMIT_MS,
  REPLAY_MAX_PULL_REQUESTS,
  REPLAY_SAMPLE_SIZE,
  replayPolicyChange,
  selectReplaySample,
} from '../../../../dist/approval/assistant/replay.js';
import { diffRiskTypes } from '../../../../dist/approval/assistant/proposal.js';
import { parseApprovalPolicy } from '../../../../dist/approval/index.js';

const risk = (overrides = {}) => ({
  id: 'db',
  name: 'Database change',
  description: 'A change to a database migration.',
  required_approvals: 1,
  ...overrides,
});
const policy = (overrides = {}) => parseApprovalPolicy({ mode: 'enforced', risk_types: [risk()], ...overrides });
/** Pull request `n` was merged `n` hours before the reference moment, so a larger number is an older one. */
const pull = (n, extra = {}) => ({
  pr_number: n,
  title: `Change ${n}`,
  files: ['db/migrate.sql'],
  reverted_by_pr_number: null,
  merged_at: new Date(Date.UTC(2026, 11, 28) - n * 3_600_000).toISOString(),
  ...extra,
});
/** A classifier that matches `db` for a database file and `docs` for any other. */
const classify = (policy, change) => JSON.stringify({
  matched_risk_type_ids: change.files.some(file => file.startsWith('db/')) ? ['db'] : ['docs'],
});

test('sample: the most recent merged pull requests, then the reverted ones beyond them', () => {
  // #5, #40 and #41 were reverted; #5 is among the recent ones and is counted once.
  const revertedBy = { 5: 50, 40: 55, 41: 56 };
  const pulls = [
    ...Array.from({ length: 60 }, (_, index) => pull(index + 1, revertedBy[index + 1] ? { reverted_by_pr_number: revertedBy[index + 1] } : {})),
    pull(999, { merged_at: null, reverted_by_pr_number: 1000 }),
  ];
  const full = selectReplaySample(pulls);
  assert.equal(full.recent, REPLAY_SAMPLE_SIZE);
  assert.equal(full.sample.length, REPLAY_SAMPLE_SIZE + 2, 'the reverted ones beyond the recent ones are added');
  assert.equal(full.reverted_added, 2);
  assert.equal(full.sample.filter(item => item.pr_number === 5).length, 1, 'a reverted one among the recent ones is counted once');
  assert.equal(full.sample.some(item => item.pr_number === 999), false, 'an unmerged one is never replayed');
  assert.equal(full.sample[0].pr_number, 1, 'the newest comes first');

  const capped = selectReplaySample([...pulls, ...Array.from({ length: 40 }, (_, index) => pull(200 + index, { reverted_by_pr_number: 300 }))], { recent: 3, max: 4 });
  assert.deepEqual([capped.recent, capped.reverted_added, capped.sample.length], [3, 1, 4]);
  assert.equal(selectReplaySample(pulls, { recent: 10, max: 1000 }).reverted_added, 2);
});

test('replay: both sides say what the gate would ask under each policy', async () => {
  const current = policy({ risk_types: [risk(), risk({ id: 'docs', name: 'Documentation', required_approvals: 0 })] });
  const candidate = policy({ risk_types: [risk({ required_approvals: 2 }), risk({ id: 'docs', name: 'Documentation', required_approvals: 0 })] });
  const pulls = [1, 2, 3, 4].map(n => pull(n)).concat([5, 6].map(n => pull(n, { files: ['docs/readme.md'] })));
  const report = await replayPolicyChange({ current, candidate, pulls, classify });
  assert.equal(report.complete, true);
  assert.deepEqual(report.sample, { recent: 6, reverted_added: 0, total: 6 });
  assert.deepEqual(report.before, { zeros: 2, ones: 4, twos: 0 });
  assert.deepEqual(report.after, { zeros: 2, ones: 0, twos: 4 });
  assert.deepEqual(report.classifier_errors, { before: 0, after: 0 });
  assert.equal(report.sample.total, 6);
});

test('replay: the reverted pull requests a candidate would let through are named', async () => {
  const current = policy();
  const relaxed = policy({ risk_types: [risk({ required_approvals: 0 })] });
  const pulls = [pull(1, { reverted_by_pr_number: 9 }), pull(2, { reverted_by_pr_number: 10 }), pull(3)];
  const report = await replayPolicyChange({ current, candidate: relaxed, pulls, classify });
  assert.deepEqual(report.reverted, { total: 2, still_blocked: 0, unblocked_pr_numbers: [1, 2] });
  const tightened = await replayPolicyChange({ current, candidate: policy({ risk_types: [risk({ required_approvals: 2 })] }), pulls, classify });
  assert.deepEqual(tightened.reverted, { total: 2, still_blocked: 2, unblocked_pr_numbers: [] });
});

test('replay: a failed or unknown classification asks for an approval, as in the gate', async () => {
  const current = policy();
  const candidate = policy({ risk_types: [risk({ required_approvals: 0 })] });
  const pulls = [1, 2, 3, 4].map(n => pull(n));
  const report = await replayPolicyChange({
    current,
    candidate,
    pulls,
    // Under the candidate the model fails on #3 and names a risk type that does not exist on #4.
    classify: (side, change) => {
      if (side !== candidate) return classify(side, change);
      if (change.title === 'Change 3') throw new Error('connection reset');
      if (change.title === 'Change 4') return JSON.stringify({ matched_risk_type_ids: ['ghost'] });
      return classify(side, change);
    },
  });
  assert.deepEqual(report.classifier_errors, { before: 0, after: 2 });
  // The candidate asks nothing of #1 and #2; #3 and #4 fail closed to one approval each.
  assert.deepEqual(report.after, { zeros: 2, ones: 2, twos: 0 });
});

test('replay: a policy without risk types reaches no model', async () => {
  let calls = 0;
  const counted = (side, change) => { calls += 1; return classify(side, change); };
  const report = await replayPolicyChange({ current: policy({ risk_types: [] }), candidate: policy(), pulls: [pull(1), pull(2)], classify: counted });
  // Two pull requests, classified under the candidate only.
  assert.equal(calls, 2);
  assert.deepEqual(report.before, { zeros: 0, ones: 2, twos: 0 }, 'an empty policy fails closed to one approval');
  assert.deepEqual(report.after, { zeros: 0, ones: 2, twos: 0 });
});

test('replay: a replay that runs out of time is incomplete and counts only what it classified', async () => {
  let clock = 0;
  const pulls = Array.from({ length: 12 }, (_, index) => pull(index + 1));
  const report = await replayPolicyChange({
    current: policy(),
    candidate: policy({ risk_types: [risk({ required_approvals: 2 })] }),
    pulls,
    classify,
    now: () => (clock += 1000),
    limitMs: 5000,
    concurrency: 1,
  });
  assert.equal(report.complete, false);
  const classified = report.before.zeros + report.before.ones + report.before.twos;
  assert.ok(classified > 0 && classified < 12, `${classified} of 12 classified`);
  assert.equal(report.after.zeros + report.after.ones + report.after.twos, classified, 'each classified one is counted on both sides');
  assert.ok(report.duration_ms >= 5000);
});

test('proposed defaults, pending Owner sign-off: the replay\'s limits', () => {
  assert.equal(REPLAY_SAMPLE_SIZE, 30);
  assert.equal(REPLAY_MAX_PULL_REQUESTS, 50);
  assert.equal(REPLAY_CONCURRENCY, 4);
  assert.equal(REPLAY_LIMIT_MS, 120_000);
});

test('diff: what a candidate changes to the risk types', () => {
  const base = parseApprovalPolicy({ risk_types: [risk(), risk({ id: 'docs', name: 'Documentation', required_approvals: 0 })] }).risk_types;
  const candidate = parseApprovalPolicy({
    risk_types: [risk({ required_approvals: 2, required_signals: ['ci_green'] }), risk({ id: 'release', name: 'Release', required_approvals: 2 })],
  }).risk_types;
  assert.deepEqual(diffRiskTypes(base, candidate), {
    added: ['release'],
    removed: ['docs'],
    changed: [{ id: 'db', fields: { required_approvals: { before: 1, after: 2 }, required_signals: { before: [], after: ['ci_green'] } } }],
    unchanged: 0,
  });
  assert.deepEqual(diffRiskTypes(base, base), { added: [], removed: [], changed: [], unchanged: 2 });
});
