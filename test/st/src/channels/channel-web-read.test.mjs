import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { channelFixture, repositoryAssistant, boundGroup, inGroup, post, until } from '../../../fixtures/channel-fixture.mjs';
import { channelAll, channelGet } from '../../../../dist/channels/repo.js';

// Web page reading for the assistants: the control plane asks the deployment's crawl4ai (BOT_CRAWL4AI_URL, with the token
// in BOT_CRAWL4AI_TOKEN_FILE); the group's web search switch covers it; refused addresses never reach the reader; an
// unavailable reader is a tool error, never a failed turn.
const answer = (res, message) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 12, completion_tokens: 4 } })); };
const say = (res, content) => answer(res, { role: 'assistant', content });
const call = (res, name, args = {}) => answer(res, { role: 'assistant', content: null, tool_calls: [{ id: 'call-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const offered = body => body.tools.map(t => t.function.name);
const toolResults = body => body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
const sent = f => f.wire.sent.map(s => JSON.stringify(s.content));
const row = (f, receipt) => channelGet(f.h.store, 'SELECT * FROM channel_inbox WHERE id=?', receipt.value.operation_id);
const done = (f, receipt) => until(() => row(f, receipt), r => ['completed', 'failed'].includes(r?.state));

// A public address that needs no DNS in the test sandbox, and a page quoting a token.
const pageUrl = 'https://93.184.215.14/docs/guide';
const leakedToken = 'ghp_' + 'A1b2C3d4'.repeat(5);
/** A fake crawl4ai on loopback that records each request and checks the platform's token. */
async function crawl4ai(t) {
  const requests = [], dir = mkdtempSync(join(tmpdir(), 'web-read-token-')), tokenFile = join(dir, 'api_token');
  writeFileSync(tokenFile, 'fixture-reader-token\n');
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url, authorization: req.headers.authorization, body: JSON.parse(raw) });
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.authorization !== 'Bearer fixture-reader-token') { res.statusCode = 401; res.end(JSON.stringify({ detail: 'Authentication required' })); return; }
    res.end(JSON.stringify({ success: true, results: [{ url: pageUrl, redirected_url: pageUrl, success: true, status_code: 200, metadata: { title: 'Fixture guide' },
      markdown: { raw_markdown: '# Fixture guide\n\nInstall it. Leaked: ' + leakedToken } }] }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  return { url: `http://127.0.0.1:${server.address().port}`, tokenFile, requests };
}
/** The reader's environment for this test only; undefined leaves a variable unset. */
function readerEnv(t, url, tokenFile) {
  const previous = { url: process.env.BOT_CRAWL4AI_URL, token: process.env.BOT_CRAWL4AI_TOKEN_FILE };
  const set = (name, value) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
  set('BOT_CRAWL4AI_URL', url); set('BOT_CRAWL4AI_TOKEN_FILE', tokenFile);
  t.after(() => { set('BOT_CRAWL4AI_URL', previous.url); set('BOT_CRAWL4AI_TOKEN_FILE', previous.token); });
}
async function group(t) { const f = await channelFixture(t); await repositoryAssistant(f); f.chat = await boundGroup(f); return f; }
const binding = f => channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', f.chat.id);
const configure = async (f, extra) => f.admin(`/api/channels/chats/${f.chat.id}/service-binding`, 'PUT', {
  scope: { kind: 'repositories', repositories: ['101'] }, enabled: true, expected_revision: (await binding(f)).revision, ...extra });
/** One @-message whose turn calls web_read once and then answers. */
async function readTurn(f, text, args = { url: pageUrl }) {
  const bodies = [];
  f.modelState.respond = async (body, res) => { bodies.push(body); return bodies.length === 1 ? call(res, 'web_read', args) : say(res, '读到了：' + text); };
  const receipt = await post(f.h, f.id, inGroup(text));
  assert.equal((await done(f, receipt)).state, 'completed');
  return bodies;
}

test('a group assistant reads a public page through the bundled reader; the web search switch turns reading off too', async t => {
  const reader = await crawl4ai(t); readerEnv(t, reader.url, reader.tokenFile);
  const f = await group(t);
  const list = (await f.admin('/api/channels/service-bindings')).value;
  assert.equal(list.web_read_available, true);

  const bodies = await readTurn(f, '看看这个文档');
  assert.ok(offered(bodies[0]).includes('web_read'));
  const [read] = toolResults(bodies[1]);
  assert.deepEqual(read, { url: pageUrl, final_url: pageUrl, status_code: 200, title: 'Fixture guide', start: 0, total_chars: read.total_chars,
    content: '# Fixture guide\n\nInstall it. Leaked: [REDACTED]', truncated: false });
  assert.equal(reader.requests.length, 1);
  assert.equal(reader.requests[0].path, '/crawl'); assert.equal(reader.requests[0].authorization, 'Bearer fixture-reader-token');
  assert.deepEqual(reader.requests[0].body.urls, [pageUrl]);
  const turn = await channelGet(f.h.store, 'SELECT id FROM channel_service_turns ORDER BY created_at DESC LIMIT 1');
  assert.deepEqual((await channelAll(f.h.store, "SELECT type,name FROM channel_service_events WHERE turn_id=? AND type LIKE 'tool_%' ORDER BY sequence", turn.id)).map(e => [e.type, e.name]),
    [['tool_call', 'web_read'], ['tool_result', 'web_read']]);
  await until(() => sent(f).some(s => s.includes('读到了：看看这个文档')));

  // Internal addresses are refused by the control plane before the reader sees them.
  for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://bot:8791/healthz', 'http://192.168.111.175:8791/']) {
    const refused = await readTurn(f, '读内网 ' + url, { url });
    assert.equal(toolResults(refused[1])[0].error, 'web_read_blocked', url);
  }
  assert.equal(reader.requests.length, 1);

  // Off: neither web tool is offered, and a call is refused without reaching the reader.
  assert.equal((await configure(f, { web_search: false })).value.web_search, false);
  const quiet = await readTurn(f, '再读一次');
  assert.ok(!offered(quiet[0]).includes('web_read')); assert.ok(!offered(quiet[0]).includes('web_search'));
  assert.deepEqual(toolResults(quiet[1]), [{ error: 'tool_not_allowed' }]);
  assert.equal(reader.requests.length, 1);
  assert.equal((await configure(f, { web_search: true })).value.web_search, true);
  assert.ok(offered((await readTurn(f, '打开后再读'))[0]).includes('web_read'));
  assert.equal(reader.requests.length, 2);
});

test('an unavailable reader gives the model a tool error and the turn still answers', async t => {
  const reader = await crawl4ai(t);
  readerEnv(t, 'http://127.0.0.1:9', reader.tokenFile);
  const f = await group(t);
  const [, after] = await readTurn(f, '读不到也要回答');
  const [failed] = toolResults(after);
  assert.equal(failed.error, 'web_read_unavailable'); assert.match(failed.detail, /answer without reading the page/);
  await until(() => sent(f).some(s => s.includes('读到了：读不到也要回答')));
  // A missing token file makes the reader unavailable the same way (readerEnv restores both variables after the test).
  process.env.BOT_CRAWL4AI_URL = reader.url; process.env.BOT_CRAWL4AI_TOKEN_FILE = join(tmpdir(), 'no-such-reader-token');
  const [, missing] = await readTurn(f, '没有令牌');
  assert.match(toolResults(missing)[0].detail, /token is missing/);
});

test('without a reader in the deployment no assistant offers web_read', async t => {
  readerEnv(t, '', undefined);
  const f = await group(t);
  assert.equal((await f.admin('/api/channels/service-bindings')).value.web_read_available, false);
  const bodies = await readTurn(f, '能读网页吗');
  assert.ok(!offered(bodies[0]).includes('web_read'));
  assert.deepEqual(toolResults(bodies[1]), [{ error: 'tool_not_allowed' }]);
});

test('the management assistant offers web_read whenever the deployment has a reader', async t => {
  const reader = await crawl4ai(t);
  const f = await channelFixture(t);
  const ask = async content => {
    const bodies = [];
    f.modelState.respond = async (body, res) => {
      bodies.push(body);
      return offered(body).includes('web_read') && bodies.length === 1 ? call(res, 'web_read', { url: pageUrl, max_chars: 1000 }) : say(res, '好的。');
    };
    const conversation = (await f.admin('/api/management/conversations', 'POST', { scope: 'platform' })).value.conversation.id;
    const message = (await f.admin(`/api/management/conversations/${conversation}/messages`, 'POST', { source_message: 'read-' + content, content })).value;
    await until(async () => (await f.admin(`/api/management/conversations/${conversation}`)).value.messages.find(m => m.id === message.id)?.state === 'completed');
    return bodies;
  };
  readerEnv(t, reader.url, reader.tokenFile);
  const on = await ask('读一下这个页面');
  assert.ok(offered(on[0]).includes('web_read'));
  assert.equal(toolResults(on[1])[0].title, 'Fixture guide');
  assert.match(toolResults(on[1])[0].content, /\[REDACTED\]/);
  process.env.BOT_CRAWL4AI_URL = '';
  const off = await ask('再读一下');
  assert.ok(!offered(off[0]).includes('web_read'));
  assert.equal(reader.requests.length, 1);
});
