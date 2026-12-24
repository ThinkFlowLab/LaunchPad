import test from 'node:test';
import assert from 'node:assert/strict';
import { Redactor } from '../../../../dist/agent/common.js';
import { errorDetail } from '../../../../dist/github/client.js';
import { routeTokenPermissions, writeRoute, writeTokenScopeValid } from '../../../../dist/github/write.js';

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
