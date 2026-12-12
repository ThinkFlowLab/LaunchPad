import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { channelFixture, repositoryAssistant, boundGroup, inGroup, post, until } from '../../../fixtures/channel-fixture.mjs';
import { channelAll, channelGet } from '../../../../dist/channels/repo.js';

// Web search for the assistants (#1533): the control plane queries the deployment's SearXNG (BOT_SEARXNG_URL); a group
// binding can turn it off; an unavailable service is a tool error, never a failed turn.
const answer = (res, message) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 12, completion_tokens: 4 } })); };
const say = (res, content) => answer(res, { role: 'assistant', content });
const call = (res, name, args = {}) => answer(res, { role: 'assistant', content: null, tool_calls: [{ id: 'call-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const offered = body => body.tools.map(t => t.function.name);
const toolResults = body => body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
const sent = f => f.wire.sent.map(s => JSON.stringify(s.content));
const row = async (f, receipt) => (await channelGet(f.h.store, 'SELECT * FROM channel_inbox WHERE id=?', receipt.value.operation_id));
const done = (f, receipt) => until(() => row(f, receipt), r => ['completed', 'failed'].includes(r?.state));

// A page quoting a token: search results lose credential shapes before the model reads them.
const leakedToken = 'ghp_' + 'A1b2C3d4'.repeat(5);
/** A fake SearXNG on loopback that records each query. */
async function searxng(t) {
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://searxng'); requests.push(url);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ query: url.searchParams.get('q'), results: [
      { title: 'Codex CLI', url: 'https://example.test/codex', content: 'A terminal coding agent. Leaked: ' + leakedToken, engines: ['github'] },
      { title: 'Inline script', url: 'javascript:alert(1)', content: 'dropped' },
    ], unresponsive_engines: [['google', 'CAPTCHA']] }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}
/** BOT_SEARXNG_URL for this test only; undefined leaves it unset. */
function searchUrl(t, value) {
  const previous = process.env.BOT_SEARXNG_URL;
  if (value === undefined) delete process.env.BOT_SEARXNG_URL; else process.env.BOT_SEARXNG_URL = value;
  t.after(() => { if (previous === undefined) delete process.env.BOT_SEARXNG_URL; else process.env.BOT_SEARXNG_URL = previous; });
}
async function group(t) { const f = await channelFixture(t); await repositoryAssistant(f); f.chat = await boundGroup(f); return f; }
const binding = async f => (await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', f.chat.id));
const configure = async (f, extra) => f.admin(`/api/channels/chats/${f.chat.id}/service-binding`, 'PUT', {
  scope: { kind: 'repositories', repositories: ['101'] }, enabled: true, expected_revision: (await binding(f)).revision, ...extra });
/** One @-message whose turn calls web_search once and then answers. */
async function searchTurn(f, text, args = { query: 'codex cli', category: 'it' }) {
  const bodies = [];
  f.modelState.respond = async (body, res) => { bodies.push(body); return bodies.length === 1 ? call(res, 'web_search', args) : say(res, '查到了：' + text); };
  const receipt = await post(f.h, f.id, inGroup(text));
  assert.equal((await done(f, receipt)).state, 'completed');
  return bodies;
}

test('a group assistant searches through the bundled service by default; the group can turn it off and on (#1533)', async t => {
  const search = await searxng(t); searchUrl(t, search.url);
  const f = await group(t);
  const list = (await f.admin('/api/channels/service-bindings')).value;
  assert.equal(list.web_search_available, true);
  assert.equal(list.bindings.find(b => b.chat_id === f.chat.id).web_search, true);

  const bodies = await searchTurn(f, '对比一下 Codex CLI');
  assert.ok(offered(bodies[0]).includes('web_search'));
  const [found] = toolResults(bodies[1]);
  assert.deepEqual(found.results, [{ title: 'Codex CLI', url: 'https://example.test/codex', snippet: 'A terminal coding agent. Leaked: [REDACTED]', engines: ['github'] }]);
  assert.deepEqual(found.unresponsive_engines, ['google: CAPTCHA']);
  assert.deepEqual(Object.fromEntries(search.requests[0].searchParams), { q: 'codex cli', format: 'json', categories: 'it', pageno: '1', safesearch: '0' });
  const turn = (await channelGet(f.h.store, 'SELECT id FROM channel_service_turns ORDER BY created_at DESC LIMIT 1'));
  assert.deepEqual((await channelAll(f.h.store, "SELECT type,name FROM channel_service_events WHERE turn_id=? AND type LIKE 'tool_%'", turn.id)).map(e => [e.type, e.name]),
    [['tool_call', 'web_search'], ['tool_result', 'web_search']]);
  await until(() => sent(f).some(s => s.includes('查到了：对比一下 Codex CLI')));

  // Off: a new binding revision; the tool is no longer offered and a call is refused without reaching the service.
  const revision = (await binding(f)).revision;
  const off = await configure(f, { web_search: false });
  assert.equal(off.status, 200); assert.equal(off.value.web_search, false); assert.equal((await binding(f)).revision, revision + 1);
  const quiet = await searchTurn(f, '再搜一次');
  assert.ok(!offered(quiet[0]).includes('web_search'));
  assert.deepEqual(toolResults(quiet[1]), [{ error: 'tool_not_allowed' }]);
  assert.equal(search.requests.length, 1);
  // An edit that does not name the switch keeps it; a wrong type is refused.
  assert.equal((await configure(f, { participation: 'mentions' })).value.web_search, false);
  assert.equal((await configure(f, { web_search: 'yes' })).value.error, 'invalid_field');
  assert.equal((await configure(f, { web_search: true })).value.web_search, true);
  const again = await searchTurn(f, '打开后再搜');
  assert.ok(offered(again[0]).includes('web_search')); assert.equal(search.requests.length, 2);
});

test('an unavailable search service gives the model a tool error and the turn still answers (#1533)', async t => {
  searchUrl(t, 'http://127.0.0.1:9');
  const f = await group(t);
  const bodies = await searchTurn(f, '搜不到也要回答');
  const [failed] = toolResults(bodies[1]);
  assert.equal(failed.error, 'web_search_unavailable'); assert.match(failed.detail, /Answer without web search/);
  await until(() => sent(f).some(s => s.includes('查到了：搜不到也要回答')));
  assert.equal((await channelGet(f.h.store, "SELECT count(*) n FROM channel_service_turns WHERE state='completed'")).n, 1);
});

test('without a search service in the deployment no assistant offers web_search (#1533)', async t => {
  searchUrl(t, '');
  const f = await group(t);
  const list = (await f.admin('/api/channels/service-bindings')).value;
  assert.equal(list.web_search_available, false);
  // The group's own switch keeps its value; it does nothing until the deployment has the service.
  assert.equal(list.bindings.find(b => b.chat_id === f.chat.id).web_search, true);
  const bodies = await searchTurn(f, '能搜吗');
  assert.ok(!offered(bodies[0]).includes('web_search'));
  assert.deepEqual(toolResults(bodies[1]), [{ error: 'tool_not_allowed' }]);
});

test('the management assistant offers web_search whenever the deployment has the service (#1533)', async t => {
  const search = await searxng(t);
  const f = await channelFixture(t);
  const ask = async content => {
    const bodies = [];
    f.modelState.respond = async (body, res) => {
      bodies.push(body);
      return offered(body).includes('web_search') && bodies.length === 1 ? call(res, 'web_search', { query: 'searxng json api' }) : say(res, '好的。');
    };
    const conversation = (await f.admin('/api/management/conversations', 'POST', { scope: 'platform' })).value.conversation.id;
    const message = (await f.admin(`/api/management/conversations/${conversation}/messages`, 'POST', { source_message: 'web-' + content, content })).value;
    await until(async () => (await f.admin(`/api/management/conversations/${conversation}`)).value.messages.find(m => m.id === message.id)?.state === 'completed');
    return bodies;
  };
  searchUrl(t, search.url);
  const on = await ask('搜一下 SearXNG');
  assert.ok(offered(on[0]).includes('web_search'));
  assert.equal(toolResults(on[1])[0].results[0].url, 'https://example.test/codex');
  assert.equal(search.requests.at(-1).searchParams.get('q'), 'searxng json api');
  process.env.BOT_SEARXNG_URL = '';
  const off = await ask('再搜一下');
  assert.ok(!offered(off[0]).includes('web_search'));
  assert.equal(search.requests.length, 1);
});
