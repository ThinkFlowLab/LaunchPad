import { acceptanceFixture } from '../../../fixtures/acceptance-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { harness, setup, account, repository, pinLegacyTaskConfiguration } from '../../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { piRuntime } from '../../../../dist/agent/pi.js';
import { blobValue, taskInput } from '../../../../dist/storage/payloads.js';
import { setGrant } from '../../../../dist/tasks/grants.js';

import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
const head = 'a'.repeat(40), base = 'b'.repeat(40), tree = 'c'.repeat(40);
// One PR review with a GitHub App account, run to the end against a GitHub that records every request, and the credential
// it carried: the App's JWT or the installation token. The project computer is a stand-in whose agent returns a review.
async function reviewFixture(t, options = {}) {
  const requests = [], reviews = [], comments = [], checkRuns = [];
  const prBody = options.prBody ?? 'Please review.';
  const prFiles = options.files ?? [{ filename: 'a.js', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' }];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://fixture'), path = decodeURIComponent(url.pathname), method = req.method;
    requests.push({ request: `${method} ${path}`, credential: req.headers.authorization?.startsWith('Bearer eyJ') ? 'jwt' : 'installation' });
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const repo = '/repos/fixture/project-101', pull = /\/(?:pulls|issues)\/(\d+)/.exec(path)?.[1], n = pull || '7';
    if (path === '/app') return send({ id: 123, slug: 'fixture-app' });
    if (path === repo + '/installation') return send({ id: 55, account: { id: 10 }, permissions: { contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', metadata: 'read' } });
    if (path === '/app/installations/55/access_tokens') return send({ token: 'ghs_fixture', expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write' } }, 201);
    if (path === '/users/fixture-app[bot]') return send({ id: 999, login: 'fixture-app[bot]' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    if (path === repo + '/pulls/' + n) return send({ id: 7000 + Number(n), number: Number(n), state: 'open', draft: false, title: 'Change', body: prBody, user: { id: 800, login: 'contributor' },
      head: { sha: head, ref: 'feature', repo: { id: 101 } }, base: { ref: 'main', sha: base }, labels: [] });
    if (path === repo + '/issues/5') return send({ number: 5, state: 'open', title: 'Add pricing discount', body: 'Requirements:\n- Apply the new discount\n- Document the new option', user: { id: 800, login: 'contributor' } });
    if (path === repo + '/git/ref/heads/main') return send({ object: { sha: base } });
    if (/\/git\/commits\/[a-f0-9]{40}$/.test(path)) return send({ sha: path.slice(-40), tree: { sha: tree } });
    if (path === repo + '/git/trees/' + tree) return send({ sha: tree, tree: [], truncated: false });
    if (path === repo + `/pulls/${n}/files`) return send(prFiles);
    if (path === repo + `/pulls/${n}/reviews`) { if (method === 'POST') { reviews.push(JSON.parse(raw)); return send({ id: 1, user: { id: 999 } }); } return send([]); }
    if (path === repo + `/pulls/${n}/reviews/1/comments`) return send([]);
    if (path === repo + `/pulls/${n}/comments`) return send([]);
    if (path === repo + `/issues/${n}/comments`) { if (method === 'POST') { comments.push(JSON.parse(raw)); return send({ id: 2, user: { id: 999 }, html_url: 'https://github.invalid/c/2' }, 201); } return send([]); }
    if (path === repo + '/labels') return send([]);
    if (path === repo + `/issues/${n}/labels`) return send(method === 'POST' ? JSON.parse(raw).labels.map(name => ({ name })) : []);
    if (/^\/repos\/fixture\/project-101\/commits\/[a-f0-9]{40}\/check-runs$/.test(path) && method === 'GET') {
      const sha = path.split('/').at(-2), name = url.searchParams.get('check_name');
      const runs = checkRuns.filter(r => r.head_sha === sha && (!name || r.name === name));
      return send({ total_count: runs.length, check_runs: runs });
    }
    if (path === repo + '/check-runs' && method === 'POST') {
      const run = { id: 900 + checkRuns.length, ...JSON.parse(raw) };
      checkRuns.push(run);
      return send(run, 201);
    }
    if (/^\/repos\/fixture\/project-101\/check-runs\/\d+$/.test(path) && method === 'PATCH') {
      const run = checkRuns.find(r => String(r.id) === path.split('/').at(-1));
      if (!run) return send({ message: 'Not Found' }, 404);
      Object.assign(run, JSON.parse(raw));
      return send(run);
    }
    if (path === '/installation/token' && method === 'DELETE') { res.writeHead(204); return res.end(); }
    return send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(resolve => server.close(resolve)));
  const review = { submitted: true, submission_name: 'post_review', submission: { summary: 'Reviewed.', recommendation: 'comment',
    findings: [{ body: 'Check this line.', format: 'inline', actionable: true, within_goal: true, requires_human_decision: false, selection_reason: 'On the change', path: 'a.js', line: 1, side: 'RIGHT' }],
    ...(options.submission ?? {}) } };
  const manager = { call: async (_method, path, body) => {
    if (path.endsWith('/parallel')) return { parallel: body.tasks };
    if (!path.endsWith('/execute')) return { repository_id: '101', state, generation: 1, desired: 'ready', revision: 1, computer: {} };
    const type = body.request.type;
    if (type === 'workspace_agent_runtime') return { ok: true, result: { ...piRuntime } };
    if (type === 'workspace_snapshot') return { ok: true, result: { tree_sha: body.request.tree_sha } };
    if (type === 'workspace_finalize') return { ok: true, result: { tree_sha: tree, local_sha: head, files: [] } };
    if (type === 'workspace_agent_start') return { ok: true, result: { started: true } };
    if (['workspace_agent_gateway', 'workspace_agent_config', 'workspace_context'].includes(type)) return { ok: true, result: { written: true } };
    if (type === 'workspace_agent_poll') return { ok: true, result: { state: 'completed', result: review } };
    return { ok: true, result: {} };
  } };
  let engine, state = 'ready';
  const h = await harness(t, manager, store => ({ engine: engine = new TaskEngine(store, manager, 'http://127.0.0.1:' + server.address().port, undefined, acceptanceFixture) }));
  t.after(() => engine.close());
  const { admin } = await setup(h), privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const a = await account(admin, { type: 'github_app', app_id: '123', private_key: privateKey, token: undefined }); await repository(admin, a.id, '101');
  const model = (await admin('/api/models', 'POST', { repository_id: '101', api_url: 'https://model.invalid/v1', api_key: 'fixture-model-key', model_name: 'fixture' })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true, model_id: model.id });
  return { h, engine, requests, reviews, comments, checkRuns, computer: value => { state = value; }, run: async (number = 7) => {
    const id = 'review-pr-' + number;
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES(?,'101','task.request','queued',?,?,?,?)",
      id, 'Review PR #' + number, number, head, JSON.stringify({ generic: true, intent: 'review', target: { type: 'pr', number, ref: head }, request: 'Review PR #' + number }));
    await setGrant(h.store, copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', id), ['review'], 'fixture', null);
    requests.length = 0; await engine.tick(); await engine.active.get(id);
    return copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', id);
  } };
}
const tally = requests => requests.reduce((counts, { request }) => ({ ...counts, [request]: (counts[request] || 0) + 1 }), {});

// Measured on the review above: 31 requests (28 with the installation token) before these limits were set. The git mirror
// that production uses replaces the three commit and tree reads.
test('a PR review stays within its GitHub request budget, and a second one skips the bot identity lookups', async t => {
  const f = await reviewFixture(t), budget = (requests, total, installation) => {
    const used = { total: requests.length, installation: requests.filter(r => r.credential === 'installation').length };
    assert.ok(used.total <= total && used.installation <= installation, JSON.stringify({ used, by_request: tally(requests) }));
  };
  let task = await f.run(7);
  assert.equal(task.status, 'succeeded', task.error_code); assert.equal(f.reviews.length, 1); assert.equal(f.comments.length, 1);
  // This engine has no Git cache. The review context and Check Run must distinguish an unavailable scan from a skipped one.
  const input = taskInput(f.h.store, task.input);
  assert.equal(input.review_scan.status, 'unavailable');
  assert.equal(input.review_scan.reason, 'git_cache_unavailable');
  assert.equal(input.review_scan.head_sha, head);
  assert.deepEqual(JSON.parse(blobValue(f.h.store, input.context_files)['review_scan.json']), input.review_scan);
  assert.equal(input.target_meta.review_scan.reason, input.review_scan.reason);
  assert.equal(f.checkRuns.length, 1);
  assert.equal(f.checkRuns[0].name, 'launchpad/code-review');
  assert.equal(f.checkRuns[0].head_sha, head);
  assert.equal(f.checkRuns[0].conclusion, 'action_required');
  assert.equal(f.checkRuns[0].output.annotations?.length, 1);
  assert.equal(f.checkRuns[0].output.annotations[0].path, 'a.js');
  assert.match(f.checkRuns[0].output.summary, /review_scan.*unavailable.*git_cache_unavailable/);
  // Unified task.request separates the least-privilege read token, the scoped in_progress check-run token, and the review write token.
  budget(f.requests, 31, 24);
  // Unified task.request reads the PR once to prepare and once to publish (well within the legacy 7-read budget).
  assert.ok((tally(f.requests)['GET /repos/fixture/project-101/pulls/7'] || 0) <= 7);
  task = await f.run(8); assert.equal(task.status, 'succeeded', task.error_code);
  // A second review of the same head updates the same Check Run instead of stacking a duplicate.
  assert.equal(f.checkRuns.length, 1);
  assert.ok(f.requests.some(r => r.request === 'PATCH /repos/fixture/project-101/check-runs/900'));
  budget(f.requests, 28, 22);
  assert.deepEqual(['GET /app', 'GET /users/fixture-app[bot]'].map(request => tally(f.requests)[request] || 0), [0, 0]);
});

test('a medium/large PR review publishes a logical walkthrough and linked Issue compliance in one pass', async t => {
  const files = [
    { filename: 'a.js', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-old\n+new' },
    ...Array.from({ length: 9 }, (_, index) => ({ filename: `src/mod${index}.js`, status: 'added', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+x' })),
  ];
  const f = await reviewFixture(t, {
    prBody: 'Implements the requested discount.\n\nFixes #5',
    files,
    submission: {
      summary: '已完成检视。',
      walkthrough: {
        layers: [
          { title: '计费逻辑', summary: '新增折扣计算。', files: ['a.js'] },
          { title: '模块接线', summary: '接入各模块入口。', files: ['src/mod0.js', 'src/mod1.js'] },
        ],
        impact: '影响现有结账总额计算。',
      },
      compliance: [{
        issue_number: 5,
        requirements: [
          { requirement: '应用新折扣', status: 'covered', evidence: 'a.js 的折扣计算' },
          { requirement: '补充选项文档', status: 'missing' },
        ],
      }],
    },
  });
  const task = await f.run(7);
  assert.equal(task.status, 'succeeded', task.error_code);
  assert.equal(f.comments.length, 1);
  const body = f.comments[0].body;
  assert.ok(body.indexOf('已完成检视。') < body.indexOf('Issue #5 需求对照（1 项疑似遗漏，1/2 已覆盖）'), body);
  assert.ok(body.indexOf('Issue #5 需求对照（1 项疑似遗漏，1/2 已覆盖）') < body.indexOf('改动导读（2 层）'), body);
  assert.match(body, /<details open>\n<summary><strong>Issue #5 需求对照（1 项疑似遗漏，1\/2 已覆盖）<\/strong><\/summary>/);
  assert.match(body, /<details>\n<summary><strong>改动导读（2 层）<\/strong><\/summary>/);
  assert.ok(body.indexOf('**计费逻辑**') < body.indexOf('**模块接线**'));
  assert.match(body, /\*\*影响面\*\*：影响现有结账总额计算/);
  assert.ok(body.indexOf('疑似遗漏：补充选项文档') < body.indexOf('已覆盖：应用新折扣（a.js 的折扣计算）'), body);
  assert.match(body, /已覆盖：应用新折扣（a\.js 的折扣计算）/);
  assert.match(body, /疑似遗漏：补充选项文档/);
  const input = JSON.parse(task.input);
  assert.equal(input.linked_issues[0].number, 5);
  assert.equal(input.linked_issues[0].title, 'Add pricing discount');
  assert.ok(f.requests.some(r => r.request === 'GET /repos/fixture/project-101/issues/5'));
});

test('a review waiting for its project computer asks GitHub for nothing', async t => {
  const f = await reviewFixture(t); f.computer('failed');
  const task = await f.run(7);
  assert.deepEqual([task.status, task.error_code, f.requests.length], ['waiting_environment', 'environment_not_ready', 0]);
});
