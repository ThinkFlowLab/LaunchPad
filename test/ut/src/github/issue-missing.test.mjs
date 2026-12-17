import test from 'node:test';
import assert from 'node:assert/strict';
import { groupIssueFindings, missingDetails } from '../../../../dist/github/issue-missing.js';
import { summaryComment } from '../../../../dist/github/text.js';

const request = { requires_human_decision: true, human_action: 'Please clarify' };

test('summaryComment infers an Issue from a decision unless the caller specifies a PR', () => {
  const input = {
    language: 'en', overview: 'Need context.', discussion: [], coverage: '', resolved: [], human: [],
    pending: [
      { id: 'f1', title: 'URL', body: 'Which link?', requires_human_decision: true },
      { id: 'f1', title: 'Stale', body: 'Older copy', requires_human_decision: true },
    ],
  };
  const humanDecision = { kind: 'missing_info', missing_items: ['URL', 'Browser'] };
  const issue = summaryComment({ ...input, humanDecision });
  assert.match(issue, /Needed information \(2\)[\s\S]*Which link\?[\s\S]*- Browser/);
  assert.doesNotMatch(issue, /Older copy/);
  const pr = summaryComment({ ...input, kind: 'pr', humanDecision });
  assert.match(pr, /Pending issues \(1\)[\s\S]*Which link\?/);
  assert.equal(pr, summaryComment({ ...input, kind: 'pr' }));
});

test('issue requests keep the first spelling and match whole normalized phrases in request order', () => {
  const validity = { ...request, title: 'URL expiry', body: 'How long?' };
  const link = { ...request, title: 'URL', body: 'Which link?' };
  const note = { title: 'URL', body: 'See the logs' };
  const { missingItems, confirmedFindings } = groupIssueFindings([validity, note, link], [' ＵＲＬ？ ', 'url', 'URL expiry'], false);
  assert.deepEqual(missingItems.map(group => group.text), ['ＵＲＬ？', 'URL expiry']);
  assert.deepEqual(missingItems.map(group => group.items), [[link], [validity]]);
  assert.deepEqual(confirmedFindings, [note]);
});

test('a finding uses the first matching request and its extra details appear just once', () => {
  const first = { ...request, title: 'Width', body: 'Browser?' };
  const next = { ...request, title: 'Width', body: 'In pixels' };
  const { missingItems } = groupIssueFindings([first, next], ['Browser', 'Width'], true);
  assert.deepEqual(missingItems.map(group => group.items), [[first, next], []]);
  assert.equal(missingDetails(missingItems[0], 'Width'), 'Browser\n\nPlease clarify\n\nIn pixels');
});

test('human decisions require a missing-information signal and fall back to the action for keyless content', () => {
  const item = { ...request, title: '？', body: '？' };
  assert.deepEqual(groupIssueFindings([item], [], false).confirmedFindings, [item]);
  assert.deepEqual(groupIssueFindings([item], [], true).missingItems[0].items, [item]);
  const { missingItems } = groupIssueFindings([item], ['Please clarify'], true);
  assert.equal(missingItems.length, 1);
  assert.deepEqual(missingItems[0].items, [item]);
  assert.equal(missingDetails(missingItems[0], 'Please clarify'), '？');
});
