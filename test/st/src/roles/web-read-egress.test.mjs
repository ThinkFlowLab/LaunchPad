import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { runRole } from '../../../../dist/roles/run.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { configureDispatch } from '../../../../dist/dispatch/worker.js';
import { call, results, fixture } from '../../../fixtures/roles-v2-fixture.mjs';
import { alice, issue, fixture as dispatchFixture, toolCall } from '../dispatch/dispatch-fixture.mjs';

// The Manager model decides events here, not the legacy fixtures' rule decider.
configureDispatch(null);

// Task-side entries get web_read only where their computer has internet egress, like the native WebFetch of external
// CLIs: a project whose super administrator turned egress off keeps its network isolation.
const pageUrl = 'https://93.184.215.14/release-notes';
function readerEnv(t, url) {
  const previous = process.env.BOT_CRAWL4AI_URL; process.env.BOT_CRAWL4AI_URL = url;
  t.after(() => { if (previous === undefined) delete process.env.BOT_CRAWL4AI_URL; else process.env.BOT_CRAWL4AI_URL = previous; });
}
async function crawl4ai(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; requests.push(JSON.parse(raw));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ success: true, results: [{ url: pageUrl, redirected_url: pageUrl, success: true, status_code: 200, metadata: { title: 'Release notes' }, markdown: { raw_markdown: 'Version 2 is out.' } }] }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

test('a project role reads web pages only when its computer has internet egress', async t => {
  const reader = await crawl4ai(t); readerEnv(t, reader.url);
  const f = await fixture(t, body => {
    const names = body.tools.map(tool => tool.function.name), observed = results(body.messages);
    return names.includes('web_read') && !observed.length ? call('web_read', { url: pageUrl }) : call('finish', { tools: names, observed });
  });
  await f.put({ roles: [] });
  const withEgress = await runRole(f.spec, 'dev', undefined, undefined, { prepare: async () => ({ containerOptions: { egress: true } }) });
  assert.ok(withEgress.result.tools.includes('web_read'));
  assert.equal(withEgress.result.observed[0].title, 'Release notes'); assert.equal(withEgress.result.observed[0].content, 'Version 2 is out.');
  assert.deepEqual(reader.requests.map(r => r.urls), [[pageUrl]]);
  const isolated = await runRole(f.spec, 'test', undefined, undefined, { prepare: async () => ({ containerOptions: { egress: false } }) });
  assert.ok(!isolated.result.tools.includes('web_read'));
  assert.ok(isolated.result.tools.includes('finish'));
  assert.equal(reader.requests.length, 1);
});

test('the Manager\'s event dispatch without a computer of its own has no egress and no web_read', async t => {
  readerEnv(t, 'http://127.0.0.1:9');
  const f = await dispatchFixture(t);
  f.state.message = () => toolCall('ignore_event', { reason: 'fixture' }, 'c1');
  assert.equal(await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue, sender: alice }, 'web-read-dispatch'), 1);
  await f.run();
  const names = f.requests[0].tools.map(tool => tool.function.name);
  assert.ok(names.includes('ignore_event')); assert.ok(!names.includes('web_read'), names.join(','));
});
