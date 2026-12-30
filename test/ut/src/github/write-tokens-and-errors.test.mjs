import test from 'node:test';
import assert from 'node:assert/strict';
import { Redactor } from '../../../../dist/agent/common.js';
import { errorDetail } from '../../../../dist/github/client.js';
import { routeTokenPermissions, writePath, writeRoute, writeTokenScopeValid } from '../../../../dist/github/write.js';

test('routeTokenPermissions maps each route to minimal read/write GitHub permissions and never requests workflows', () => {
  const cases = [
    ['POST', '/pulls', { title: 'Fix', head: 'bot/issue-1', base: 'main' }, undefined, { pull_requests: 'write', contents: 'read' }],
    ['PATCH', '/pulls/7', { title: 'Retitled', body: 'updated' }, undefined, { pull_requests: 'write' }],
    ['PATCH', '/pulls/7', { base: 'release' }, undefined, { pull_requests: 'write', contents: 'read' }],
    ['PATCH', '/pulls/7', { title: 'Retarget', base: 'release' }, undefined, { pull_requests: 'write', contents: 'read' }],
    ['PUT', '/pulls/7/update-branch', {}, undefined, { pull_requests: 'write', contents: 'write' }],
    ['PUT', '/pulls/7/merge', { merge_method: 'rebase' }, undefined, { contents: 'write', pull_requests: 'write' }],
    ['POST', '/pulls/7/reviews', { event: 'COMMENT', body: 'ok' }, undefined, { pull_requests: 'write' }],
    ['PUT', '/pulls/7/reviews/21/dismissals', { message: 'stale' }, undefined, { pull_requests: 'write' }],
    ['POST', '/pulls/7/comments', { body: 'note' }, undefined, { pull_requests: 'write' }],
    ['POST', '/pulls/7/requested_reviewers', { reviewers: ['alice'] }, undefined, { pull_requests: 'write' }],
    ['POST', '/issues', { title: 'Bug', body: 'details' }, undefined, { issues: 'write' }],
    ['POST', '/issues/5/comments', { body: 'hi' }, 'issues', { issues: 'write' }],
    ['POST', '/issues/7/comments', { body: 'hi' }, 'pull_requests', { pull_requests: 'write' }],
    ['PATCH', '/issues/comments/11', { body: 'edit' }, 'issues', { issues: 'write' }],
    ['PUT', '/contents/docs/a.md', { message: 'm', content: 'YQ==' }, undefined, { contents: 'write' }],
    ['POST', '/git/refs', { ref: 'refs/heads/feat', sha: 'a'.repeat(40) }, undefined, { contents: 'write' }],
    ['POST', '/merges', { base: 'feat', head: 'a'.repeat(40) }, undefined, { contents: 'write' }],
    ['POST', '/actions/workflows/nightly.yml/dispatches', { ref: 'main' }, undefined, { actions: 'write' }],
    ['POST', '/actions/runs/99/rerun', undefined, undefined, { actions: 'write' }],
    ['POST', '/actions/runs/99/cancel', undefined, undefined, { actions: 'write' }],
  ];

  for (const [method, path, body, resolvedResource, expected] of cases) {
    const entry = writeRoute(method, path);
    assert.ok(entry, `${method} ${path}`);
    const actual = routeTokenPermissions(entry, body, resolvedResource);
    assert.deepEqual(actual, expected, `${method} ${path}`);
    assert.equal(Object.hasOwn(actual, 'workflows'), false, `${method} ${path} must never request workflows`);
  }
});

test('writeTokenScopeValid verifies exact resource and read/write level matches while allowing metadata: read', () => {
  // Valid single-resource and mixed read/write scopes.
  assert.equal(writeTokenScopeValid({ pull_requests: 'write', contents: 'read', metadata: 'read' }, { pull_requests: 'write', contents: 'read' }), true);
  assert.equal(writeTokenScopeValid({ pull_requests: 'write', contents: 'read' }, { pull_requests: 'write', contents: 'read' }), true);
  assert.equal(writeTokenScopeValid({ pull_requests: 'write', contents: 'write', metadata: 'read' }, { pull_requests: 'write', contents: 'write' }), true);
  assert.equal(writeTokenScopeValid({ issues: 'write', metadata: 'read' }, { issues: 'write' }), true);

  // Escalated, downgraded, missing, extra, or invalid metadata permissions must all be rejected.
  assert.equal(writeTokenScopeValid({ pull_requests: 'write', contents: 'write', metadata: 'read' }, { pull_requests: 'write', contents: 'read' }), false);
  assert.equal(writeTokenScopeValid({ pull_requests: 'write', contents: 'read', metadata: 'read' }, { pull_requests: 'write', contents: 'write' }), false);
  assert.equal(writeTokenScopeValid({ pull_requests: 'read', contents: 'read', metadata: 'read' }, { pull_requests: 'write', contents: 'read' }), false);
  assert.equal(writeTokenScopeValid({ pull_requests: 'write', metadata: 'read' }, { pull_requests: 'write', contents: 'read' }), false);
  assert.equal(writeTokenScopeValid({ pull_requests: 'write', contents: 'read', workflows: 'write', metadata: 'read' }, { pull_requests: 'write', contents: 'read' }), false);
  assert.equal(writeTokenScopeValid({ pull_requests: 'write', contents: 'read', issues: 'read', metadata: 'read' }, { pull_requests: 'write', contents: 'read' }), false);
  assert.equal(writeTokenScopeValid({ pull_requests: 'write', contents: 'read', metadata: 'read' }, { pull_requests: 'write' }), false);
  assert.equal(writeTokenScopeValid({ pull_requests: 'write', contents: 'read', metadata: 'write' }, { pull_requests: 'write', contents: 'read' }), false);
  assert.equal(writeTokenScopeValid({ metadata: 'read' }, {}), false);
});

test('errorDetail formats GitHub message and errors[] across object, string, empty, truncated and redacted payloads', () => {
  const token = 'ghs_unit_secret_token_12345';
  const redactor = new Redactor();
  redactor.add('model-secret-value');

  // Plain message without errors[].
  assert.equal(errorDetail({ message: 'Validation Failed' }, redactor, token, 422), 'Validation Failed');
  assert.equal(errorDetail({ message: 'Validation Failed', errors: [] }, redactor, token, 422), 'Validation Failed');

  // Real GitHub private repo POST /pulls error object (code: custom).
  assert.equal(
    errorDetail({ message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message: 'not all refs are readable' }] }, redactor, token, 422),
    'Validation Failed (PullRequest: not all refs are readable)',
  );

  // Resource + field + code without custom message.
  assert.equal(
    errorDetail({ message: 'Validation Failed', errors: [{ resource: 'PullRequest', field: 'head', code: 'invalid' }] }, redactor, token, 422),
    'Validation Failed (PullRequest.head: invalid)',
  );

  // Resource + field + non-custom code + message.
  assert.equal(
    errorDetail({ message: 'Validation Failed', errors: [{ resource: 'Issue', field: 'title', code: 'missing_field', message: 'Title is required' }] }, redactor, token, 422),
    'Validation Failed (Issue.title: Title is required (missing_field))',
  );

  // Code already mentioned inside message should not be repeated.
  assert.equal(
    errorDetail({ message: 'Validation Failed', errors: [{ resource: 'PullRequest', field: 'head', code: 'invalid', message: 'Head ref is invalid' }] }, redactor, token, 422),
    'Validation Failed (PullRequest.head: Head ref is invalid)',
  );

  // String entries, mixed entries, duplicates, identical-to-base, and malformed entries.
  assert.equal(
    errorDetail({
      message: 'Validation Failed',
      errors: [
        'A pull request already exists for owner:bot/issue-330.',
        'Validation Failed',
        'A pull request already exists for owner:bot/issue-330.',
        { resource: 'PullRequest', field: 'base', code: 'invalid' },
        {},
        null,
        123,
      ],
    }, redactor, token, 422),
    'Validation Failed (A pull request already exists for owner:bot/issue-330.; PullRequest.base: invalid)',
  );

  // Missing top-level message falls back to formatted errors[]; missing both falls back to HTTP status.
  assert.equal(
    errorDetail({ errors: [{ resource: 'PullRequest', field: 'base', code: 'invalid' }] }, redactor, token, 422),
    'PullRequest.base: invalid',
  );
  assert.equal(errorDetail({}, redactor, token, 422), 'GitHub HTTP 422');
  assert.equal(errorDetail(null, redactor, token, 502), 'GitHub HTTP 502');

  // Redaction of token and registered secrets in both message and errors[], ignoring untrusted extra fields.
  const redacted = errorDetail({
    message: `Rejected for ${token}`,
    errors: [
      { resource: 'PullRequest', field: 'head', code: 'custom', message: `secret model-secret-value and ${token}\nAuthorization: Bearer top-secret` },
      `string leak ${token} model-secret-value`,
    ],
    extra: 'never-expose-extra-field',
  }, redactor, token, 422);
  assert.ok(!redacted.includes(token), redacted);
  assert.ok(!redacted.includes('model-secret-value'), redacted);
  assert.ok(!redacted.includes('never-expose-extra-field'), redacted);
  assert.ok(redacted.includes('PullRequest.head:'), redacted);
  assert.ok(redacted.includes('[REDACTED]'), redacted);

  // Length cap preserves errors[] even when top-level message is long, and bounds overall output to 320 chars.
  const longBase = errorDetail({
    message: 'Long prefix '.repeat(25),
    errors: [{ resource: 'PullRequest', field: 'head', code: 'invalid' }],
  }, redactor, token, 422);
  assert.ok(longBase.length <= 320, String(longBase.length));
  assert.ok(longBase.includes('PullRequest.head: invalid'), longBase);

  const longErrors = errorDetail({
    message: 'Validation Failed',
    errors: Array.from({ length: 10 }, (_, idx) => `Detailed validation failure number ${idx} ${'x'.repeat(60)}`),
  }, redactor, token, 422);
  assert.ok(longErrors.length <= 320, String(longErrors.length));
  assert.ok(longErrors.endsWith('…'), longErrors);
});

test('writeRoute accepts 1–19 digit 64-bit GitHub global IDs, preserves comment ID precision as string, and rejects invalid or overlong IDs', () => {
  const runId11 = '20512345678';
  const jobId12 = '123456789012';
  const globalId19 = '9223372036854775807';

  // Actions run_id and job_id routes accept 11–19 digit global IDs.
  for (const path of [
    `/actions/runs/${runId11}/rerun`,
    `/actions/runs/${runId11}/rerun-failed-jobs`,
    `/actions/runs/${runId11}/rerun-pending-jobs`,
    `/actions/runs/${runId11}/cancel`,
    `/actions/runs/${runId11}/force-cancel`,
    `/actions/runs/${globalId19}/rerun-failed-jobs`,
    `/actions/jobs/${jobId12}/rerun`,
    `/actions/jobs/${globalId19}/rerun`,
  ]) {
    const entry = writeRoute('POST', path);
    assert.equal(entry?.resource, 'actions', `POST ${path}`);
  }

  // Issue/PR comment and review global ID routes accept 11–19 digit IDs; comment routes keep exact string precision.
  for (const [method, path, expectedComment] of [
    ['PATCH', `/issues/comments/${runId11}`, runId11],
    ['DELETE', `/issues/comments/${globalId19}`, globalId19],
  ]) {
    const entry = writeRoute(method, path);
    assert.equal(entry?.resource, 'comment', `${method} ${path}`);
    assert.equal(typeof entry?.comment, 'string', `${method} ${path} comment must remain a string`);
    assert.equal(entry?.comment, expectedComment, `${method} ${path} must preserve exact 64-bit ID`);
  }

  for (const [method, path] of [
    ['PUT', `/pulls/7/reviews/${jobId12}`],
    ['PUT', `/pulls/7/reviews/${globalId19}`],
    ['POST', `/pulls/7/reviews/${globalId19}/events`],
    ['PUT', `/pulls/7/reviews/${globalId19}/dismissals`],
    ['POST', `/pulls/7/comments/${jobId12}/replies`],
    ['POST', `/pulls/7/comments/${globalId19}/replies`],
    ['PATCH', `/pulls/comments/${jobId12}`],
    ['PATCH', `/pulls/comments/${globalId19}`],
    ['DELETE', `/pulls/comments/${globalId19}`],
  ]) {
    const entry = writeRoute(method, path);
    assert.equal(entry?.resource, 'pull_requests', `${method} ${path}`);
  }

  // Zero, leading zero, negative, non-digit, 20-digit global IDs, 11-digit repo-local numbers, and traversals are rejected.
  const overflow20 = '12345678901234567890';
  const overflowRepo11 = '12345678901';
  for (const [method, path] of [
    ['POST', '/actions/runs/0/rerun'],
    ['POST', '/actions/runs/01234567890/rerun'],
    ['POST', '/actions/runs/-1/rerun'],
    ['POST', '/actions/runs/abc/rerun'],
    ['POST', `/actions/runs/${overflow20}/rerun`],
    ['POST', `/actions/runs/${overflow20}/rerun-failed-jobs`],
    ['POST', `/actions/runs/${overflow20}/cancel`],
    ['POST', '/actions/jobs/0/rerun'],
    ['POST', '/actions/jobs/012345678901/rerun'],
    ['POST', '/actions/jobs/job123/rerun'],
    ['POST', `/actions/jobs/${overflow20}/rerun`],
    ['PATCH', '/issues/comments/0'],
    ['PATCH', '/issues/comments/01234567890'],
    ['DELETE', '/issues/comments/abc'],
    ['PATCH', `/issues/comments/${overflow20}`],
    ['PUT', '/pulls/7/reviews/0'],
    ['PUT', '/pulls/7/reviews/01234567890'],
    ['PUT', `/pulls/7/reviews/${overflow20}`],
    ['POST', `/pulls/7/reviews/${overflow20}/events`],
    ['PUT', `/pulls/7/reviews/${overflow20}/dismissals`],
    ['POST', `/pulls/7/comments/${overflow20}/replies`],
    ['PATCH', '/pulls/comments/0'],
    ['PATCH', '/pulls/comments/01234567890'],
    ['DELETE', `/pulls/comments/${overflow20}`],
    ['PATCH', `/issues/${overflowRepo11}`],
    ['PATCH', `/pulls/${overflowRepo11}`],
    ['PUT', `/pulls/${overflowRepo11}/reviews/${jobId12}`],
    ['PATCH', `/milestones/${overflowRepo11}`],
    ['POST', `/actions/runs/${runId11}/../cancel`],
    ['PATCH', `/issues/comments/${runId11}/../1`],
  ]) {
    assert.equal(writeRoute(method, path), null, `expected rejected route: ${method} ${path}`);
  }

  for (const traversalPath of [
    `/actions/runs/${runId11}/../cancel`,
    `/actions/runs/${runId11}%2f..%2fcancel`,
    `/issues/comments/${runId11}/%2e%2e/1`,
  ]) {
    assert.equal(writePath(traversalPath), null, `expected rejected path: ${traversalPath}`);
  }
});
