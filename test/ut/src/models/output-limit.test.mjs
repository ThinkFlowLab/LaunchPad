import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { Redactor, TaskError } from '../../../../dist/agent/common.js';
import { requestModel } from '../../../../dist/agent/gateway.js';
import { openModel } from '../../../../dist/agent/model.js';
import { saveModelMetadata } from '../../../../dist/models/catalog.js';
import {
  CACHE_TTL_MS,
  clearOutputTokenCapCache,
  effectiveOutputTokenCap,
  extractRequestOutputTokens,
  GUESSED_CAP_CACHE_TTL_MS,
  isContextOverflowMessage,
  MAX_OUTPUT_LIMIT_DOWNGRADES,
  outputLimitCacheKey,
  parseOutputTokenLimitError,
  recordDiscoveredOutputTokenCap,
} from '../../../../dist/models/output-limit.js';
import { createModelGatewayHub } from '../../../../dist/harness/model-gateway.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

test('parseOutputTokenLimitError parses explicit provider ceilings and falls back along step-down ladder without swallowing context overflow', () => {
  // Explicit bracket range (DeepSeek / OpenAI-compatible relays)
  assert.deepEqual(
    parseOutputTokenLimitError(400, 'Invalid max_tokens value, the valid range of max_tokens is [1, 8192]', 32768),
    { nextMaxOutputTokens: 8192, providerCap: 8192 },
  );
  // Explicit Anthropic greater-than message
  assert.deepEqual(
    parseOutputTokenLimitError(400, 'max_tokens: 32768 > 4096, which is the maximum allowed number of output tokens for this model', 32768),
    { nextMaxOutputTokens: 4096, providerCap: 4096 },
  );

  // Context overflow detector distinguishes context limits from output-cap and parameter errors
  assert.equal(isContextOverflowMessage("This model's maximum context length is 32768 tokens"), true);
  assert.equal(isContextOverflowMessage('prompt is too long: input length and max_tokens exceed context limit'), true);
  assert.equal(isContextOverflowMessage('context window exceeded'), true);
  assert.equal(isContextOverflowMessage('valid range of max_completion_tokens is [1, 8192]'), false);
  assert.equal(isContextOverflowMessage('unsupported parameter: reasoning_effort'), false);
  // Explicit OpenAI <= message
  assert.deepEqual(
    parseOutputTokenLimitError(400, "Invalid 'max_completion_tokens': integer above maximum value. Expected a value <= 16384, but got 32768 instead.", 32768),
    { nextMaxOutputTokens: 16384, providerCap: 16384 },
  );
  // Explicit "supports at most" phrasing
  assert.deepEqual(
    parseOutputTokenLimitError(400, 'max_tokens is too large: 32768. This model supports at most 4096 completion tokens.', 32768),
    { nextMaxOutputTokens: 4096, providerCap: 4096 },
  );
  // Explicit "between 1 and N" phrasing on HTTP 422
  assert.deepEqual(
    parseOutputTokenLimitError(422, 'max_output_tokens must be between 1 and 6000', 32768),
    { nextMaxOutputTokens: 6000, providerCap: 6000 },
  );
  // Explicit output-field ceilings that also mention context window parenthetically still downgrade
  assert.deepEqual(
    parseOutputTokenLimitError(400, 'max_completion_tokens must be <= 16384, the context window is 128000', 32768),
    { nextMaxOutputTokens: 16384, providerCap: 16384 },
  );
  assert.deepEqual(
    parseOutputTokenLimitError(400, 'Invalid max_tokens: 32768 is too large. max_tokens must be less than or equal to 8192 (context window 32768).', 32768),
    { nextMaxOutputTokens: 8192, providerCap: 8192 },
  );
  // Unspecified upper bound steps down full ladder (16384 -> 8192 -> 4096 -> 2048 -> 1024)
  assert.equal(MAX_OUTPUT_LIMIT_DOWNGRADES, 5);
  assert.deepEqual(parseOutputTokenLimitError(400, 'max_tokens is too large for this model', 32768), { nextMaxOutputTokens: 16384, providerCap: null });
  assert.deepEqual(parseOutputTokenLimitError(400, 'max_tokens is too large for this model', 16384), { nextMaxOutputTokens: 8192, providerCap: null });
  assert.deepEqual(parseOutputTokenLimitError(400, 'max_tokens is too large for this model', 8192), { nextMaxOutputTokens: 4096, providerCap: null });
  assert.deepEqual(parseOutputTokenLimitError(400, 'max_tokens is too large for this model', 4096), { nextMaxOutputTokens: 2048, providerCap: null });
  assert.deepEqual(parseOutputTokenLimitError(400, 'max_tokens is too large for this model', 2048), { nextMaxOutputTokens: 1024, providerCap: null });

  // Negative cases: MUST NOT swallow context window overflow, lower-bound errors, or non-400/422 errors
  assert.equal(parseOutputTokenLimitError(400, "This model's maximum context length is 8192 tokens; key rejected", 32768), null);
  assert.equal(parseOutputTokenLimitError(400, 'input length and max_tokens exceed context limit: 120000 + 32768 > 128000', 32768), null);
  assert.equal(parseOutputTokenLimitError(400, 'input + max_tokens exceeds context window (16384)', 32768), null);
  assert.equal(parseOutputTokenLimitError(400, 'max_tokens is too large: 32768 + 100000 > 128000 context window', 32768), null);
  assert.equal(parseOutputTokenLimitError(400, 'context_length_exceeded: prompt is too long', 32768), null);
  assert.equal(parseOutputTokenLimitError(400, 'Invalid max_tokens: must be >= 1', 32768), null);
  assert.equal(parseOutputTokenLimitError(500, 'max_tokens is too large: 32768', 32768), null);
  assert.equal(parseOutputTokenLimitError(401, 'Invalid max_tokens value [1, 8192]', 32768), null);
  assert.equal(parseOutputTokenLimitError(400, 'Invalid reasoning_effort parameter', 32768), null);
});

test('output limit cache tracks discovered ceilings and invalidates when configured max_output_tokens or TTL changes', () => {
  clearOutputTokenCapCache();
  const key32k = outputLimitCacheKey({ id: 'm1', version: 1, url: 'https://relay.invalid/v1', model: 'legacy', configuredMaxOutputTokens: 32768 });
  const key16k = outputLimitCacheKey({ id: 'm1', version: 1, url: 'https://relay.invalid/v1', model: 'legacy', configuredMaxOutputTokens: 16384 });
  assert.equal(effectiveOutputTokenCap(key32k, 32768, 1000), 32768);
  recordDiscoveredOutputTokenCap(key32k, 8192, 1000);
  assert.equal(effectiveOutputTokenCap(key32k, 32768, 2000), 8192);
  // Manual change to configured max_output_tokens produces a fresh key and is not masked by stale cache.
  assert.equal(effectiveOutputTokenCap(key16k, 16384, 2000), 16384);
  // Expired cache entry falls back to configured ceiling (explicit 1h vs guessed 10m TTL).
  assert.equal(effectiveOutputTokenCap(key32k, 32768, 1000 + CACHE_TTL_MS + 1), 32768);
  const keyGuessed = outputLimitCacheKey({ id: 'm2', version: 1, url: 'https://relay.invalid/v1', model: 'legacy2', configuredMaxOutputTokens: 32768 });
  recordDiscoveredOutputTokenCap(keyGuessed, 16384, 1000, GUESSED_CAP_CACHE_TTL_MS);
  assert.equal(effectiveOutputTokenCap(keyGuessed, 32768, 1000 + GUESSED_CAP_CACHE_TTL_MS - 1), 16384);
  assert.equal(effectiveOutputTokenCap(keyGuessed, 32768, 1000 + GUESSED_CAP_CACHE_TTL_MS + 1), 32768);
  assert.equal(extractRequestOutputTokens('openai-chat-completions', { max_completion_tokens: 8192 }), 8192);
  assert.equal(extractRequestOutputTokens('anthropic-messages', { max_tokens: 4096 }), 4096);
  assert.equal(extractRequestOutputTokens('openai-responses', { max_output_tokens: 16384 }), 16384);
  clearOutputTokenCapCache();
});

test('requestModel transparently downgrades on 400 output-limit errors, caches the discovered cap, and still surfaces context overflow', async t => {
  clearOutputTokenCapCache();
  t.after(() => clearOutputTokenCapCache());

  const seen = [];
  let mode = 'cap_8192';
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    seen.push(body);
    if (mode === 'context_overflow') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: "This model's maximum context length is 8192 tokens." } }));
      return;
    }
    if (body.max_completion_tokens > 8192) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid max_tokens value, the valid range of max_tokens is [1, 8192]' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/repo','o','a')");
  await seed(store,
    'INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,?,?,?,?,?,?)',
    'm1', '101', `http://127.0.0.1:${server.address().port}/v1`, 'small-legacy-model', store.secrets.seal({ value: 'secret-key' }, 'model:m1'), 1, 'now',
  );
  const task = { id: null, repository_id: '101', kind: 'review.pr' };
  const model = openModel(store, copyGet(store, "SELECT * FROM models WHERE id='m1'"));
  assert.equal(model.capabilities.max_output_tokens, 32768);

  // First call: tries 32768 -> gets 400 [1, 8192] -> downgrades to 8192 -> succeeds!
  const first = await requestModel({ store, task, model, redactor: new Redactor(), body: { messages: [{ role: 'user', content: 'hi' }] }, requestId: 'r1' });
  assert.equal(first.status, 200);
  assert.equal(first.max_output_tokens, 8192);
  assert.deepEqual(seen.map(b => b.max_completion_tokens), [32768, 8192]);

  // Second call: hits cached cap directly with 8192 (no extra 400 round-trip).
  const second = await requestModel({ store, task, model, redactor: new Redactor(), body: { messages: [{ role: 'user', content: 'hi again' }] }, requestId: 'r2' });
  assert.equal(second.status, 200);
  assert.equal(second.max_output_tokens, 8192);
  assert.deepEqual(seen.map(b => b.max_completion_tokens), [32768, 8192, 8192]);

  // Context overflow 400 must NOT be retried by output-limit downgrade.
  mode = 'context_overflow';
  await assert.rejects(
    requestModel({ store, task, model, redactor: new Redactor(), body: { messages: [{ role: 'user', content: 'huge' }] }, requestId: 'r3' }),
    err => err instanceof TaskError && err.code === 'model_http_400',
  );
  assert.equal(seen.length, 4, 'context overflow did not trigger output-limit retries');
});

test('passthrough model gateway steps down unknown 400 output caps, caches per configuration, and bypasses cache when admin overrides max_output_tokens', async t => {
  clearOutputTokenCapCache();
  t.after(() => clearOutputTokenCapCache());

  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    seen.push({ path: req.url, limit: body.max_completion_tokens ?? body.max_tokens ?? body.max_output_tokens });
    const limit = body.max_completion_tokens ?? body.max_tokens ?? body.max_output_tokens;
    if (limit > 8192) {
      res.writeHead(400, { 'content-type': 'application/json' });
      // Intentionally vague message without numeric cap to exercise the ladder (32768 -> 16384 -> 8192).
      res.end(JSON.stringify({ error: { message: 'max_tokens is too large for this endpoint' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'ok', choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/repo','o','a')");
  await seed(store,
    'INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,?,?,?,?,?,?)',
    'm-gw', '101', `http://127.0.0.1:${server.address().port}/v1`, 'legacy-ladder-model', store.secrets.seal({ value: 'gw-secret' }, 'model:m-gw'), 1, 'now',
  );
  const hub = createModelGatewayHub();
  t.after(() => hub.closeAll());
  const token = 'rrt_' + randomBytes(16).toString('hex');
  const primaryModel = openModel(store, copyGet(store, "SELECT * FROM models WHERE id='m-gw'"));
  const handle = await hub.registerSession({
    store,
    task: { id: null, repository_id: '101', kind: 'task.request' },
    runId: 'run-gw-1',
    leaseEpoch: 1,
    runAccess: { token, check(presented) { if (presented !== token) throw new TaskError('run_token_invalid', 'failed'); } },
    redactor: new Redactor(),
    primaryModel,
    allowVisibleModels: false,
    preferLoopback: true,
  });

  // First downstream request steps down 32768 -> 16384 -> 8192 and returns 200.
  const r1 = await fetch(handle.gatewayUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ model: 'legacy-ladder-model', messages: [{ role: 'user', content: 'hi' }], max_completion_tokens: 32768 }),
  });
  assert.equal(r1.status, 200);
  await r1.json();
  assert.deepEqual(seen.map(s => s.limit), [32768, 16384, 8192]);

  // Second downstream request reuses cached 8192 immediately (1 upstream request).
  const r2 = await fetch(handle.gatewayUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ model: 'legacy-ladder-model', messages: [{ role: 'user', content: 'next' }], max_completion_tokens: 32768 }),
  });
  assert.equal(r2.status, 200);
  await r2.json();
  assert.deepEqual(seen.map(s => s.limit), [32768, 16384, 8192, 8192]);

  // Admin explicitly sets max_output_tokens=4096 -> bypasses old 32768 cache key and honors 4096.
  await saveModelMetadata(store, 'm-gw', { capabilities: { max_output_tokens: 4096 } });
  const r3 = await fetch(handle.gatewayUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ model: 'legacy-ladder-model', messages: [{ role: 'user', content: 'capped' }], max_completion_tokens: 32768 }),
  });
  assert.equal(r3.status, 200);
  await r3.json();
  assert.equal(seen.at(-1).limit, 4096);
});

test('passthrough gateway reaches <=2048 ladder rungs on vague 400 errors and does not poison cache when retries fail', async t => {
  clearOutputTokenCapCache();
  t.after(() => clearOutputTokenCapCache());

  let mode = 'fail_after_first_downgrade';
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const limit = body.max_completion_tokens ?? body.max_tokens ?? body.max_output_tokens;
    seen.push(limit);
    if (mode === 'fail_after_first_downgrade') {
      if (limit > 16384) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'max_tokens is too large for this endpoint' } }));
        return;
      }
      // Simulate upstream 500 on the downgraded retry -> must NOT cache guessed 16384!
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'temporary backend error' } }));
      return;
    }
    if (limit > 2048) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'max_tokens is too large for this endpoint' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'ok-2048', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2 } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/repo','o','a')");
  await seed(store,
    'INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,?,?,?,?,?,?)',
    'm-2048', '101', `http://127.0.0.1:${server.address().port}/v1`, 'tiny-cap-model', store.secrets.seal({ value: 'tiny-secret' }, 'model:m-2048'), 1, 'now',
  );
  const hub = createModelGatewayHub();
  t.after(() => hub.closeAll());
  const token = 'rrt_' + randomBytes(16).toString('hex');
  const primaryModel = openModel(store, copyGet(store, "SELECT * FROM models WHERE id='m-2048'"));
  const handle = await hub.registerSession({
    store,
    task: { id: null, repository_id: '101', kind: 'task.request' },
    runId: 'run-gw-2048',
    leaseEpoch: 1,
    runAccess: { token, check(presented) { if (presented !== token) throw new TaskError('run_token_invalid', 'failed'); } },
    redactor: new Redactor(),
    primaryModel,
    allowVisibleModels: false,
    preferLoopback: true,
  });

  // Failed downgraded retry returns 500 and must NOT cache 16384.
  const failed = await fetch(handle.gatewayUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ model: 'tiny-cap-model', messages: [{ role: 'user', content: 'first' }], max_completion_tokens: 32768 }),
  });
  assert.equal(failed.status, 500);
  assert.deepEqual(seen, [32768, 16384]);

  // Next request starts fresh from 32768 (proving cache was not poisoned) and walks down to 2048.
  seen.length = 0;
  mode = 'cap_2048';
  const ok = await fetch(handle.gatewayUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ model: 'tiny-cap-model', messages: [{ role: 'user', content: 'second' }], max_completion_tokens: 32768 }),
  });
  assert.equal(ok.status, 200);
  await ok.json();
  assert.deepEqual(seen, [32768, 16384, 8192, 4096, 2048]);

  // Subsequent request reuses the confirmed 2048 cap directly.
  seen.length = 0;
  const cached = await fetch(handle.gatewayUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ model: 'tiny-cap-model', messages: [{ role: 'user', content: 'third' }], max_completion_tokens: 32768 }),
  });
  assert.equal(cached.status, 200);
  await cached.json();
  assert.deepEqual(seen, [2048]);
});
