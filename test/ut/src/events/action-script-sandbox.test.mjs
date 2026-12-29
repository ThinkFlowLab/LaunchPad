import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTOMATION_SCRIPT_LIMITS,
  closeActionScriptSandbox,
  configureActionScriptSandboxForTest,
  describeAutomationScriptSdk,
  detectForbiddenScriptApis,
  dryRunAutomationScript,
  getActionScriptSandboxStatsForTest,
  PLATFORM_EVENT_SCHEMA_REGISTRY,
  runAutomationScript,
  validateAutomationScript,
} from '../../../../dist/events/index.js';

after(async () => {
  await closeActionScriptSandbox();
});
import {
  capGrantTierByCeiling,
  DISPATCH_TASK_TYPE_POLICIES,
  formatPermissionGrantDisplay,
  permissionGrantFromWrites,
  permissionGrantToWrites,
  resolveDispatchTaskTypePermissions,
  validateGithubPermissionGrant,
} from '../../../../dist/projects/permission-grant.js';

const statusEnvelope = PLATFORM_EVENT_SCHEMA_REGISTRY.status.example;

const defaultRuleContext = {
  id: 'et_ut_1',
  name: 'Gate Auto Merge',
  revision: 1,
  project_id: '101',
  repository: 'acme/app',
  script_revision: 1,
  dry_run: false,
  permissions: {
    github_write_tier: 'merge',
    capabilities: [],
  },
};

test('GithubPermissionGrant validates tiers/capabilities, syncs legacy writes, formats Chinese display, and enforces dispatch task_type boundaries', () => {
  const normalized = validateGithubPermissionGrant(
    { github_write_tier: 'comment', capabilities: ['review', 'workflow_dispatch'] },
    { allowedCapabilities: ['review', 'workflow_dispatch', 'board_data', 'pull_request', 'actions_rerun'] },
  );
  assert.deepEqual(normalized, { github_write_tier: 'comment', capabilities: ['review', 'workflow_dispatch'] });
  assert.deepEqual(permissionGrantToWrites(normalized), ['review', 'github', 'workflow_dispatch']);

  const legacy = permissionGrantFromWrites(['github', 'board_data'], { defaultGithubTier: 'issue' });
  assert.deepEqual(legacy, { github_write_tier: 'issue', capabilities: ['board_data'] });
  assert.equal(capGrantTierByCeiling('merge', 'comment'), 'comment');
  assert.equal(capGrantTierByCeiling('issue', 'read'), 'none');

  const display = formatPermissionGrantDisplay(
    { github_write_tier: 'merge', capabilities: ['pull_request'] },
    { ceiling: 'develop', autoMergePolicy: 'non_bot_only' },
  );
  assert.equal(display.effective_github_write_tier, 'develop');
  assert.match(display.summary_zh, /可合并 \(merge，受项目上限实时封顶为 可开 PR \(develop\)\)/);
  assert.match(display.summary_zh, /改代码并开 bot PR/);
  assert.match(display.summary_zh, /\.github\/workflows\//);

  // LLM Event Dispatch task_type minimum mapping: every class resolves to minimum grant, narrowing allowed, escalation refused.
  for (const [taskType, policy] of Object.entries(DISPATCH_TASK_TYPE_POLICIES)) {
    const res = resolveDispatchTaskTypePermissions({ task_type: taskType, target_type: 'pr' });
    assert.equal(res.ok, true, `${taskType} default failed`);
    assert.equal(res.grant.github_write_tier, policy.default_tier);
    assert.deepEqual(res.grant.capabilities, [...policy.default_capabilities]);
  }
  const narrowed = resolveDispatchTaskTypePermissions({
    task_type: 'triage',
    requested_tier: 'comment',
    target_type: 'issue',
  });
  assert.equal(narrowed.ok, true);
  assert.equal(narrowed.grant.github_write_tier, 'comment');

  const reviewOnIssue = resolveDispatchTaskTypePermissions({
    task_type: 'review',
    requested_tier: 'issue',
    target_type: 'issue',
  });
  assert.equal(reviewOnIssue.ok, true);

  const escalatedTier = resolveDispatchTaskTypePermissions({
    task_type: 'triage',
    requested_tier: 'merge',
    target_type: 'issue',
  });
  assert.equal(escalatedTier.ok, false);
  assert.equal(escalatedTier.code, 'dispatch_task_type_escalation_forbidden');

  const escalatedCap = resolveDispatchTaskTypePermissions({
    task_type: 'research',
    requested_writes: ['pull_request'],
    target_type: 'pr',
  });
  assert.equal(escalatedCap.ok, false);
  assert.equal(escalatedCap.code, 'dispatch_task_type_escalation_forbidden');
});

test('validateAutomationScript enforces syntax, run entrypoint, 32 KiB cap, and comment/string-aware forbidden API scanner', async () => {
  const valid = await validateAutomationScript(`
    // Comments mentioning fetch(), process.env, setTimeout are safe prose.
    const doc = "Do not use require() or eval() here";
    async function run(event, ctx) {
      const obj = { fetch: 1, process: 2 };
      ctx.log('info', doc, { obj });
      return { outcome: 'skip', summary: 'ok' };
    }
  `);
  assert.equal(valid.valid, true, valid.reason);

  // Forbidden APIs in real executable code are caught statically.
  for (const [snippet, expectedApi] of [
    ['async function run() { return await fetch("https://example.com"); }', 'fetch'],
    ['async function run() { return { outcome: "skip", summary: process.env.HOME }; }', 'process'],
    ['async function run() { require("fs"); return { outcome: "skip", summary: "x" }; }', 'require'],
    ['async function run() { setTimeout(() => {}, 10); return { outcome: "skip", summary: "x" }; }', 'setTimeout'],
    ['async function run() { eval("1+1"); return { outcome: "skip", summary: "x" }; }', 'eval'],
    ['async function run() { new Function("return 1")(); return { outcome: "skip", summary: "x" }; }', 'Function'],
    ['async function run() { await import("fs"); return { outcome: "skip", summary: "x" }; }', 'import()'],
  ]) {
    const hits = detectForbiddenScriptApis(snippet);
    assert.ok(hits.some(h => h.api === expectedApi), `expected ${expectedApi} in ${JSON.stringify(hits)} for ${snippet}`);
    const v = await validateAutomationScript(snippet);
    assert.equal(v.valid, false);
    assert.equal(v.error_code, 'forbidden_api');
  }

  // Syntax error reports exact 1-indexed line.
  const syntaxErr = await validateAutomationScript('const a = 1;\nasync function run(event, ctx) {\n  const broken = ;\n}');
  assert.equal(syntaxErr.valid, false);
  assert.equal(syntaxErr.error_code, 'syntax_error');
  assert.equal(syntaxErr.line, 3);

  // Missing run entrypoint.
  const noRun = await validateAutomationScript('const helper = () => 1;');
  assert.equal(noRun.valid, false);
  assert.equal(noRun.error_code, 'missing_run_function');

  // > 32 KiB script rejected.
  const huge = 'async function run() { return { outcome: "skip", reason: "' + 'a'.repeat(AUTOMATION_SCRIPT_LIMITS.max_script_bytes + 64) + '" }; }';
  const hugeRes = await validateAutomationScript(huge);
  assert.equal(hugeRes.valid, false);
  assert.equal(hugeRes.error_code, 'script_too_large');
});

test('QuickJS WASM action sandbox runs async Host Capability Bridge, enforces read/write/CPU/memory/promise/unhandled-error bounds, and isolates globals', async () => {
  // 1. Sequential async reads + writes + helpers + ctx.rule + ctx.log sanitization
  const calls = [];
  const okRes = await runAutomationScript({
    script: `
      async function run(event, ctx) {
        for (const name of ['fe' + 'tch', 'pro' + 'cess', 'ev' + 'al', 'set' + 'Timeout']) {
          if (typeof globalThis[name] !== 'undefined') throw new Error('leaked_global:' + name);
        }
        const prs = await ctx.github.read('GET', '/commits/' + event.data.sha + '/pulls');
        if (!prs.ok) return { outcome: 'escalate', reason: 'read_failed' };
        const pr = prs.data[0];
        ctx.log('info', 'Inspecting PR', { pr: pr.number, rule: ctx.rule.id });
        const merged = await ctx.github.write({
          method: 'PUT',
          path: '/pulls/' + pr.number + '/merge',
          body: { sha: event.data.sha, merge_method: 'squash' },
          key: 'merge:' + pr.number + ':' + event.data.sha,
        });
        if (!merged.ok) return { outcome: 'escalate', reason: merged.error };
        return { outcome: 'done', summary: 'Merged PR #' + pr.number, data: { pr: pr.number } };
      }
    `,
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: {
      githubRead: async (req) => {
        calls.push({ kind: 'read', req });
        return { ok: true, status: 200, data: [{ number: 7, state: 'open' }] };
      },
      githubWrite: async (req) => {
        calls.push({ kind: 'write', req });
        return { ok: true, status: 200, data: { merged: true } };
      },
    },
  });
  assert.equal(okRes.ok, true, `${okRes.error_code}: ${okRes.reason}`);
  assert.equal(okRes.outcome, 'done');
  assert.equal(okRes.summary, 'Merged PR #7');
  assert.equal(okRes.reads_count, 1);
  assert.equal(okRes.writes_count, 1);
  assert.equal(okRes.logs.length, 1);
  assert.equal(calls.length, 2);

  // 2. Unhandled API error ({ ok: false } returned and NEVER inspected via .ok/.error/.status) fails with unhandled_api_error!
  const unhandled = await runAutomationScript({
    script: `
      async function run(event, ctx) {
        await ctx.github.read('GET', '/pulls/999');
        return { outcome: 'done', summary: 'blindly succeeded' };
      }
    `,
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: {
      githubRead: async () => ({ ok: false, status: 404, error: 'not_found', detail: 'Not Found' }),
    },
  });
  assert.equal(unhandled.ok, false);
  assert.equal(unhandled.error_code, 'unhandled_api_error');

  // Checking res.ok explicitly allows graceful skip/escalate without triggering unhandled_api_error.
  const handled = await runAutomationScript({
    script: `
      async function run(event, ctx) {
        const res = await ctx.github.read('GET', '/pulls/999');
        if (!res.ok) return { outcome: 'skip', reason: 'not found, skipping' };
        return { outcome: 'done', summary: 'ok' };
      }
    `,
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: {
      githubRead: async () => ({ ok: false, status: 404, error: 'not_found', detail: 'Not Found' }),
    },
  });
  assert.equal(handled.ok, true, `${handled.error_code}: ${handled.reason}`);
  assert.equal(handled.outcome, 'skip');

  // 2b. ctx.github.graphql works over the host bridge, shares read quota with ctx.github.read, and enforces unhandled_api_error.
  const gqlOk = await runAutomationScript({
    script: `
      async function run(event, ctx) {
        const res = await ctx.github.graphql('query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ name } }', { owner: 'acme', name: 'app' });
        if (!res.ok) return { outcome: 'escalate', reason: res.error };
        return { outcome: 'done', summary: 'repo=' + res.data.repository.name };
      }
    `,
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: {
      githubRead: async () => ({ ok: true, status: 200, data: {} }),
      githubGraphql: async (req) => {
        assert.match(String(req.query), /repository/);
        assert.deepEqual(req.variables, { owner: 'acme', name: 'app' });
        return { ok: true, status: 200, data: { repository: { name: 'app' } } };
      },
    },
  });
  assert.equal(gqlOk.ok, true, `${gqlOk.error_code}: ${gqlOk.reason}`);
  assert.equal(gqlOk.outcome, 'done');
  assert.equal(gqlOk.summary, 'repo=app');
  assert.equal(gqlOk.reads_count, 1);

  const gqlUnhandled = await runAutomationScript({
    script: `
      async function run(event, ctx) {
        await ctx.github.graphql('query { repository(owner:"acme",name:"app"){ name } }');
        return { outcome: 'done', summary: 'ignored graphql error' };
      }
    `,
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: {
      githubRead: async () => ({ ok: true, status: 200, data: {} }),
      githubGraphql: async () => ({ ok: false, status: 403, error: 'github_proxy_graphql_forbidden', detail: 'forbidden' }),
    },
  });
  assert.equal(gqlUnhandled.ok, false);
  assert.equal(gqlUnhandled.error_code, 'unhandled_api_error');

  // 3. Read cap (> 20 combined ctx.github.read + ctx.github.graphql reads) and Write cap (> 5 writes) enforced by host bridge.
  const tooManyReads = await runAutomationScript({
    script: `
      async function run(event, ctx) {
        for (let i = 0; i < 25; i++) {
          const r = i % 2 === 0
            ? await ctx.github.read('GET', '/pulls/' + i)
            : await ctx.github.graphql('query { repository(owner:"acme",name:"app"){ name } }');
          if (!r.ok) return { outcome: 'escalate', reason: r.error };
        }
        return { outcome: 'done', summary: 'unreachable' };
      }
    `,
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: {
      githubRead: async () => ({ ok: true, status: 200, data: {} }),
      githubGraphql: async () => ({ ok: true, status: 200, data: { repository: { name: 'app' } } }),
    },
  });
  assert.equal(tooManyReads.ok, true);
  assert.equal(tooManyReads.outcome, 'escalate');
  assert.equal(tooManyReads.reason, 'read_limit_exceeded');
  assert.equal(tooManyReads.reads_count, AUTOMATION_SCRIPT_LIMITS.max_github_reads);

  const tooManyWrites = await runAutomationScript({
    script: `
      async function run(event, ctx) {
        for (let i = 0; i < 8; i++) {
          const r = await ctx.github.write({ method: 'POST', path: '/issues/1/comments', body: { body: 'hi ' + i }, key: 'k' + i });
          if (!r.ok) return { outcome: 'escalate', reason: r.error };
        }
        return { outcome: 'done', summary: 'unreachable' };
      }
    `,
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: {
      githubWrite: async () => ({ ok: true, status: 201, data: { id: 1 } }),
    },
  });
  assert.equal(tooManyWrites.ok, true);
  assert.equal(tooManyWrites.outcome, 'escalate');
  assert.equal(tooManyWrites.reason, 'write_limit_exceeded');
  assert.equal(tooManyWrites.writes_count, AUTOMATION_SCRIPT_LIMITS.max_writes);

  // 4. Dangling never-resolving Promise rejected cleanly as unresolved_promise!
  const dangling = await runAutomationScript({
    script: `
      async function run() {
        await new Promise(() => {});
        return { outcome: 'done', summary: 'never' };
      }
    `,
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: {},
  });
  assert.equal(dangling.ok, false);
  assert.equal(dangling.error_code, 'unresolved_promise');

  // 5. Infinite loop hits tight CPU timeout and memory bomb hits 16 MiB OOM limit.
  const loopRes = await runAutomationScript({
    script: 'async function run() { while (true) {} }',
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: {},
    maxCpuMs: 80,
    maxWallMs: 2_000,
  });
  assert.equal(loopRes.ok, false);
  assert.equal(loopRes.error_code, 'timeout');

  const oomRes = await runAutomationScript({
    script: 'async function run() { const a = []; for (let i = 0; i < 64; i++) a.push(new Uint8Array(1024 * 1024).fill(i)); return { outcome: "done", summary: "ok" }; }',
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: {},
    maxCpuMs: 300,
    maxWallMs: 2_000,
  });
  assert.equal(oomRes.ok, false);
  assert.equal(oomRes.error_code, 'memory_limit');

  // 6. Runtime error reports accurate 1-indexed line in script.js & stable error fingerprint.
  const errRes = await runAutomationScript({
    script: [
      'async function run(event, ctx) {',
      '  const x = null;',
      '  throw new TypeError("missing pr");',
      '}',
    ].join('\n'),
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: {},
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.error_code, 'runtime_error');
  assert.equal(errRes.line, 3);
  assert.ok(errRes.fingerprint);
});

test('describeAutomationScriptSdk single-source contract is complete and built-in pr_gate_auto_merge template executes cleanly in sandbox', async () => {
  const sdk = describeAutomationScriptSdk({ include_templates: true });
  assert.equal(sdk.sdk_version, '1');
  assert.equal(sdk.limits.max_script_bytes, 32 * 1024);
  assert.equal(sdk.limits.memory_limit_bytes, 16 * 1024 * 1024);
  assert.equal(sdk.limits.max_cpu_ms, 500);
  assert.equal(sdk.limits.max_wall_ms, 30_000);
  assert.equal(sdk.limits.max_github_reads, 20);
  assert.equal(sdk.limits.max_writes, 5);
  assert.ok(sdk.forbidden_apis.includes('fetch'));
  assert.ok(sdk.forbidden_apis.includes('setTimeout'));
  assert.ok(sdk.ctx_sdk.github.read);
  assert.ok(sdk.ctx_sdk.github.graphql);
  assert.ok(sdk.ctx_sdk.github.write);
  assert.ok(sdk.ctx_sdk.workflow.dispatch);
  assert.ok(sdk.ctx_sdk.board.write);

  const mergeTpl = sdk.templates.find(t => t.id === 'pr_gate_auto_merge');
  assert.ok(mergeTpl, 'pr_gate_auto_merge template must exist');
  const valid = await validateAutomationScript(mergeTpl.code);
  assert.equal(valid.valid, true, valid.reason);

  // 1. Run official template on a green Gate / Merge status event for a personal Fork PR via read-only GraphQL!
  const sha = 'a'.repeat(40);
  const env = {
    ...statusEnvelope,
    data: {
      ...statusEnvelope.data,
      context: 'Gate / Merge',
      state: 'success',
      head_sha: sha,
      sha,
    },
  };
  const rule = {
    id: 'et_tpl_1',
    name: 'PR Gate Auto Merge',
    revision: 1,
    project_id: '101',
    repository: 'acme/app',
    script_revision: 1,
    dry_run: true,
    permissions: {
      github_write_tier: 'merge',
      capabilities: [],
    },
  };
  const mergedWrites = [];
  const dryRun = await dryRunAutomationScript({
    script: mergeTpl.code,
    envelopes: [env],
    rule,
    createHandlers: () => ({
      githubRead: async () => ({ ok: false, status: 404, error: 'not_found' }),
      githubGraphql: async (req) => {
        assert.deepEqual(req.variables, { owner: 'acme', name: 'app' });
        return {
          ok: true,
          status: 200,
          data: {
            repository: {
              pullRequests: {
                pageInfo: { hasNextPage: false },
                nodes: [{ number: 18, state: 'OPEN', isDraft: false, headRefOid: sha }],
              },
            },
          },
        };
      },
      githubWrite: async (req) => {
        mergedWrites.push(req);
        return { ok: true, status: 200, dry_run: true, data: { dry_run: true, merged: true } };
      },
    }),
  });
  assert.equal(dryRun.evaluated, 1);
  assert.equal(dryRun.counts.done, 1, JSON.stringify(dryRun.results));
  assert.equal(mergedWrites.length, 1);
  assert.equal(mergedWrites[0].method, 'PUT');
  assert.equal(mergedWrites[0].path, '/pulls/18/merge');
  assert.equal(mergedWrites[0].body.sha, sha);

  // 2. When GraphQL is fail-closed disabled (bot_account), template falls back cleanly to scoped /search/issues + /pulls/<N> for personal Fork PRs!
  const fallbackWrites = [];
  const fallbackRun = await dryRunAutomationScript({
    script: mergeTpl.code,
    envelopes: [env],
    rule,
    createHandlers: () => ({
      githubGraphql: async () => ({
        ok: false,
        status: 403,
        error: 'github_proxy_graphql_forbidden',
        detail: 'bot_account cannot use GraphQL',
      }),
      githubRead: async (req) => {
        const path = String(req?.path || '');
        if (path.startsWith('/search/issues?')) {
          assert.ok(decodeURIComponent(path).includes('repo:acme/app'), `expected repo-scoped search query, got ${path}`);
          return { ok: true, status: 200, data: { total_count: 1, items: [{ number: 27, state: 'open' }] } };
        }
        if (path === '/pulls/27') {
          return { ok: true, status: 200, data: { number: 27, state: 'open', draft: false, head: { sha, repo: { id: 99999 } }, base: { ref: 'main' } } };
        }
        return { ok: false, status: 404, error: 'not_found' };
      },
      githubWrite: async (req) => {
        fallbackWrites.push(req);
        return { ok: true, status: 200, dry_run: true, data: { dry_run: true, merged: true } };
      },
    }),
  });
  assert.equal(fallbackRun.counts.done, 1, JSON.stringify(fallbackRun.results));
  assert.equal(fallbackWrites.length, 1);
  assert.equal(fallbackWrites[0].path, '/pulls/27/merge');
  assert.equal(fallbackWrites[0].body.sha, sha);
});

test('ActionScriptSandboxPool reuses bounded workers, enforces queue cap, recycles on idle/maxReuses, and terminates on timeout', async t => {
  await configureActionScriptSandboxForTest({ maxWorkers: 1, maxQueueSize: 1, idleTtlMs: 120, maxReuses: 3 });
  t.after(async () => {
    await configureActionScriptSandboxForTest(null);
  });

  const noopHandlers = () => ({
    githubRead: async () => ({ ok: true, status: 200, data: {} }),
    githubWrite: async () => ({ ok: true, status: 200, data: {} }),
    workflowDispatch: async () => ({ ok: true, status: 200, data: {} }),
    boardWrite: async () => ({ ok: true, status: 200, data: {} }),
  });

  // 1. Sequential calls reuse the same worker up to maxReuses.
  const r1 = await runAutomationScript({
    script: 'async function run() { return { outcome: "skip", reason: "run-1" }; }',
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: noopHandlers(),
  });
  const r2 = await runAutomationScript({
    script: 'async function run() { return { outcome: "skip", reason: "run-2" }; }',
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: noopHandlers(),
  });
  assert.equal(r1.ok, true, `${r1.error_code}: ${r1.reason}`);
  assert.equal(r2.ok, true, `${r2.error_code}: ${r2.reason}`);
  let stats = getActionScriptSandboxStatsForTest();
  assert.equal(stats.spawnedTotal, 1, 'sequential executions reuse a pooled QuickJS worker');
  assert.equal(stats.workers, 1);

  // 2. Third execution hits maxReuses=3 and explicitly terminates the worker upon release.
  const r3 = await runAutomationScript({
    script: 'async function run() { return { outcome: "skip", reason: "run-3" }; }',
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: noopHandlers(),
  });
  assert.equal(r3.ok, true, `${r3.error_code}: ${r3.reason}`);
  stats = getActionScriptSandboxStatsForTest();
  assert.equal(stats.workers, 0, 'worker terminated after hitting maxReuses');
  assert.equal(stats.terminatedTotal, 1);

  // 3. Concurrency + queue cap: 1 running + 1 queued + 2 overflow rejected cleanly.
  let releaseFirst;
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  const slowRun = runAutomationScript({
    script: 'async function run(e, ctx) { await ctx.github.read("GET", "/slow"); return { outcome: "skip", reason: "slow" }; }',
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: {
      ...noopHandlers(),
      githubRead: async () => {
        await gate;
        return { ok: true, status: 200, data: {} };
      },
    },
  });
  // Allow slowRun to acquire the single worker slot.
  await new Promise(resolve => setTimeout(resolve, 40));
  const queuedRun = runAutomationScript({
    script: 'async function run() { return { outcome: "skip", reason: "queued" }; }',
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: noopHandlers(),
  });
  const overflowRun = await runAutomationScript({
    script: 'async function run() { return { outcome: "skip", reason: "overflow" }; }',
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: noopHandlers(),
  });
  assert.equal(overflowRun.ok, false);
  assert.equal(overflowRun.error_code, 'sandbox_error');
  assert.match(overflowRun.reason, /queue limit exceeded/i);
  releaseFirst();
  assert.equal((await slowRun).ok, true);
  assert.equal((await queuedRun).ok, true);

  // 4. Idle TTL automatically terminates the idle worker.
  await new Promise(resolve => setTimeout(resolve, 260));
  stats = getActionScriptSandboxStatsForTest();
  assert.equal(stats.workers, 0, 'idle worker must be terminated after idleTtlMs');
  assert.ok(stats.terminatedTotal >= 2);

  // 5. CPU timeout and wall timeout explicitly terminate the unhealthy worker and allow subsequent runs to recover cleanly.
  const beforeCpuTimeout = getActionScriptSandboxStatsForTest().terminatedTotal;
  const cpuTimedOut = await runAutomationScript({
    script: 'async function run() { while (true) {} }',
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: noopHandlers(),
    limits: { max_cpu_ms: 40, max_wall_ms: 250 },
  });
  assert.equal(cpuTimedOut.ok, false);
  assert.equal(cpuTimedOut.error_code, 'timeout', `expected CPU timeout, got ${cpuTimedOut.error_code}: ${cpuTimedOut.reason}`);
  stats = getActionScriptSandboxStatsForTest();
  assert.equal(stats.workers, 0, 'CPU-timed-out worker must be terminated instead of returned to pool');
  assert.equal(stats.terminatedTotal, beforeCpuTimeout + 1);

  const beforeWallTimeout = stats.terminatedTotal;
  const wallTimedOut = await runAutomationScript({
    script: 'async function run(e, ctx) { await ctx.github.read("GET", "/hang"); return { outcome: "skip", reason: "never" }; }',
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: {
      ...noopHandlers(),
      githubRead: async () => {
        await new Promise(resolve => setTimeout(resolve, 400));
        return { ok: true, status: 200, data: {} };
      },
    },
    limits: { max_cpu_ms: 100, max_wall_ms: 100 },
  });
  assert.equal(wallTimedOut.ok, false);
  assert.equal(wallTimedOut.error_code, 'wall_timeout', `expected wall_timeout, got ${wallTimedOut.error_code}: ${wallTimedOut.reason}`);
  stats = getActionScriptSandboxStatsForTest();
  assert.equal(stats.workers, 0, 'wall-timed-out worker must be terminated instead of returned to pool');
  assert.equal(stats.terminatedTotal, beforeWallTimeout + 1);

  const recovered = await runAutomationScript({
    script: 'async function run() { return { outcome: "skip", reason: "recovered" }; }',
    envelope: statusEnvelope,
    rule: defaultRuleContext,
    handlers: noopHandlers(),
  });
  assert.equal(recovered.ok, true, `${recovered.error_code}: ${recovered.reason}`);
  assert.equal(recovered.reason, 'recovered');
});
