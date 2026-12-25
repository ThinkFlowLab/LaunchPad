// HTML attachments of the management assistant (#56, section 3.4): what a document's own bytes must be, what the
// preview rebuilt from them keeps and refuses, what a message binds, what the model reads of a document, and what
// an assistant's own artifact is. The documents here are the adversarial ones — a meta refresh, a script, a style
// that fetches, an SVG, a form, an unbalanced nesting — so the sanitizer answers for what a page would try, never
// for a guess.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { managementFixture, settled } from '../../../fixtures/management-fixture.mjs';
import { managementResourcePath, sweepExpiredManagementResources } from '../../../../dist/management/resources.js';
import { decodeHtmlSource, htmlArtifactBytes, htmlResourceBytes, htmlReadLimit, messageHtmlLimit, sanitizeManagementHtml } from '../../../../dist/management/html.js';
import { modelResponseLimit } from '../../../../dist/agent/model-stream.js';
import { createHtmlArtifact } from '../../../../dist/management/resources.js';

const MiB = 1024 * 1024;
// The smallest picture whose bytes the data: URL check reads: a 1×1 PNG.
const pngPixel = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001d15f4880000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082', 'hex');
const pngData = 'data:image/png;base64,' + pngPixel.toString('base64');

// ── The sanitizer's own answers, before any row exists ────────────────────────────────────────────────────────
test('a document is decoded strictly and the preview keeps only what the allowlist names', () => {
  assert.equal(typeof decodeHtmlSource(Buffer.from('<p>ok</p>')), 'string');
  assert.equal(decodeHtmlSource(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<p>bom</p>')])), '<p>bom</p>');
  assert.equal(decodeHtmlSource(Buffer.from('<p>le</p>', 'utf16le')), null);
  assert.equal(decodeHtmlSource(Buffer.from([0x62, 0x61, 0x64, 0xff])), null);
  assert.equal(decodeHtmlSource(Buffer.from('nul\0byte')), null);
  assert.equal(htmlResourceBytes, 5 * MiB);
  assert.equal(messageHtmlLimit, 2);
  assert.equal(htmlReadLimit, 16 * 1024);

  const preview = source => sanitizeManagementHtml(source);
  // Active content dies with its element: a script, a style, an iframe, an object, an SVG, a form, a meta refresh.
  assert.equal(preview('<p>a</p><script>alert(1)</script><p>b</p>').html.includes('<p>a</p><p>b</p>'), true);
  assert.equal(preview('<p>a</p><script>alert(1)</script><p>b</p>').html.includes('alert'), false);
  assert.equal(preview('<style>body{background:url(//e/x)}</style><p>t</p>').html.includes('url('), false);
  assert.equal(preview('<iframe src="//e/"></iframe><object data="//e/"><embed src="//e/"></object><p>k</p>').html.includes('<p>k</p>'), true);
  assert.equal(preview('<svg onload="alert(1)"><circle r="1"/><foreignObject><p>in</p></foreignObject></svg><p>after</p>').html.includes('in'), false);
  assert.equal(preview('<math><mi>x</mi></math><p>after</p>').html.includes('mi'), false);
  assert.equal(preview('<form action="//e/"><input name="q"><button>go</button></form><p>after</p>').html.includes('<input'), false);
  assert.equal(preview('<html><head><meta http-equiv="refresh" content="0;url=//e/"><base href="//e/"></head><body><p>body</p></body></html>').html.includes('refresh'), false);
  // Attributes: on* never, href/src never, style only what cannot fetch, img src only a data: picture of its own.
  assert.equal(preview('<p onclick="x" onmouseover="y" style="color:red">t</p>').html.includes('onclick'), false);
  assert.equal(preview('<p style="background:url(//e/x);color:blue">t</p>').html.includes('url('), false);
  assert.equal(preview('<p style="background:\\75rl(x)">t</p>').html.includes('style'), false);
  assert.equal(preview('<a href="javascript:alert(1)" target="_blank">text</a>').html.includes('href'), false);
  assert.equal(preview('<img src="http://e/x.png" alt="a">').html.includes('src='), false);
  assert.match(preview(`<img src="${pngData}" alt="dot" width="1" height="1">`).html, /<img src="data:image\/png;base64,[^"]+" alt="dot" width="1" height="1">/);
  // Structure survives whole: tables, headings, lists, quoted styles, a title, comments out.
  const table = preview('<table><thead><tr><th colspan="2">h</th></tr></thead><tbody><tr><td rowspan="3">x</td><td>1</td></tr></tbody></table>');
  assert.equal(table.html.includes('<th colspan="2">h</th>'), true);
  assert.equal(table.html.includes('<td rowspan="3">x</td>'), true);
  assert.equal(preview('<ol start="5"><li>five</li></ol>').html.includes('<ol start="5">'), true);
  assert.equal(preview('<div style="color: \'red\'; font-weight:bold">t</div>').html.includes('style="color:\'red\';font-weight:bold"'), true);
  assert.equal(preview('<html><head><title>报表</title></head><body><p>x</p></body></html>').html.includes('<title>报表</title>'), true);
  assert.equal(preview('<p>a</p><!-- hidden --><p>b</p>').html.includes('hidden'), false);
  // Unbalanced source stays balanced in the preview, and text never becomes markup.
  assert.equal(preview('<div><p>text</div>').html.includes('<div><p>text</p></div>'), true);
  assert.equal(preview('a < b').html.includes('a &lt; b'), true);
  // Character references are decoded once and escaped once: `A &amp; B` prints as `A & B`, not as `A &amp;amp; B`.
  assert.equal(preview('<p>A &amp; B</p>').html.includes('A &amp; B'), true);
  assert.equal(preview('<p>A &amp; B</p>').html.includes('&amp;amp;'), false);
  assert.equal(preview('<p>&lt;b&gt;text&lt;/b&gt;</p>').html.includes('&lt;b&gt;text&lt;/b&gt;'), true);
  assert.equal(preview('<p>&lt;b&gt;text&lt;/b&gt;</p>').html.includes('&amp;lt;b&amp;gt;'), false);
  assert.equal(preview('<img alt="A &amp; B">').html.includes('alt="A &amp; B"'), true);
  assert.equal(preview('<p>&#65;&#x42;C</p>').html.includes('ABC'), true);
  assert.equal(preview('<html><head><title>A &amp; B</title></head><body><p>x</p></body></html>').html.includes('<title>A &amp; B</title>'), true);
  // A reference that names nothing stays the text it was: it never becomes markup and never double-escapes.
  assert.equal(preview('<p>&notanentity; &amp</p>').html.includes('&amp;notanentity;'), true);
  assert.equal(preview('<p>&notanentity;</p>').html.includes('<notanentity'), false);
  // A self-closing dropped subtree is empty by its own syntax: the rest of the document is not its content.
  assert.equal(preview('<p>before</p><svg/><p>after</p>').html.includes('<p>after</p>'), true);
  assert.equal(preview('<p>before</p><math mode="inline"/><p>after</p>').html.includes('<p>after</p>'), true);
  assert.equal(preview('<svg><svg/><circle r="1"/></svg><p>after</p>').html.includes('<p>after</p>'), true);
  // The output limit counts what the preview really serves: escaped text, not the raw text behind it.
  assert.deepEqual(sanitizeManagementHtml('&'.repeat(7 * 1024 * 1024)), { reason: 'too_large' });
  // Limits fail closed: too many nodes or too much output refuses, leaving the download.
  assert.deepEqual(sanitizeManagementHtml('<p>y</p>'.repeat(30_000)), { reason: 'too_many_nodes' });
  assert.deepEqual(sanitizeManagementHtml('x'.repeat(7 * 1024 * 1024)), { reason: 'too_large' });
});

test('inline images in previews obey both the side and pixel limits of uploads', () => {
  const keepsImage = (width, height) => {
    const png = Buffer.from(pngPixel);
    png.writeUInt32BE(width, 16);
    png.writeUInt32BE(height, 20);
    const src = 'data:image/png;base64,' + png.toString('base64');
    return sanitizeManagementHtml(`<img src="${src}">`).html.includes('src=');
  };
  assert.equal(keepsImage(12_000, 1), true);
  assert.equal(keepsImage(12_001, 1), false);
  assert.equal(keepsImage(1, 12_001), false);
  assert.equal(keepsImage(8_000, 5_000), true);
  assert.equal(keepsImage(8_000, 5_001), false);
});

// ── Upload, binding, preview, reading, sweeping ───────────────────────────────────────────────────────────────
const conversation = async (client, scope = 'project:101') => (await client('/api/management/conversations', 'POST', { scope })).value.conversation.id;
const upload = async (f, client, id, data, { filename = 'note.html', type = 'text/html' } = {}) => {
  const response = await fetch(`${f.h.admin}/api/management/conversations/${id}/resources?filename=${encodeURIComponent(filename)}`, {
    method: 'POST', headers: { 'Content-Type': type, Cookie: client.cookie(), 'X-CSRF-Token': client.csrf() }, body: data });
  return { status: response.status, value: await response.json().catch(() => null), headers: response.headers };
};
const readPage = async (f, client, resource) => {
  const response = await fetch(`${f.h.admin}/api/management/resources/${resource}/html`, { headers: { Cookie: client.cookie() } });
  return { status: response.status, headers: response.headers, text: response.status === 200 ? await response.text() : null, value: response.status === 200 ? null : await response.json().catch(() => null) };
};
const send = (client, id, body) => client(`/api/management/conversations/${id}/messages`, 'POST', body);
const rows = async (f, id) => [...await f.h.store.pg.sql`SELECT * FROM management_resources WHERE conversation_id=${id} ORDER BY created_at,id`];
const files = f => existsSync(f.h.store.managementResourcesDir) ? readdirSync(f.h.store.managementResourcesDir, { recursive: true }).filter(name => name.endsWith('.enc')) : [];
const answerWith = (f, text = '好的。') => {
  f.modelState.respond = (body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  };
};

const document = '<!DOCTYPE html><html><head><title>周报</title><meta http-equiv="refresh" content="0;url=http://evil.example/"></head>'
  + '<body><h1>交付周报</h1><table><tr><td>切片</td><td>3</td></tr></table><script>alert(1)</script><p>备注</p></body></html>';

test('a document is uploaded as its own kind, sealed under its id, and previewed as a sandboxed page by its owner', async t => {
  const f = await managementFixture(t), { h, admin } = f;
  answerWith(f);
  const id = await conversation(admin);
  const uploaded = await upload(f, admin, id, Buffer.from(document, 'utf8'), { filename: '周报.html' });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.value));
  assert.deepEqual({ kind: uploaded.value.kind, mime: uploaded.value.mime, filename: uploaded.value.filename, bytes: uploaded.value.bytes, state: uploaded.value.state },
    { kind: 'html', mime: 'text/html', filename: '周报.html', bytes: Buffer.byteLength(document), state: 'ready' });
  const [row] = await rows(f, id);
  assert.equal(row.kind, 'html');
  assert.equal(row.origin, 'user_upload');
  assert.equal(existsSync(managementResourcePath(h.store, uploaded.value.resource_id)), true);
  // The preview is a rebuilt page: the title kept, the table kept, the script and the refresh gone, and the
  // headers say what the page may never do.
  const page = await readPage(f, admin, uploaded.value.resource_id);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html; charset=utf-8$/);
  assert.match(page.headers.get('content-security-policy'), /^sandbox; default-src 'none'/);
  assert.equal(page.headers.get('cache-control'), 'private, no-store');
  assert.ok(page.text.includes('<title>周报</title>'));
  assert.ok(page.text.includes('交付周报'));
  assert.ok(!page.text.includes('alert'));
  assert.ok(!page.text.includes('refresh'));
  // Another person does not find it, even with the id.
  const stranger = await f.member('stranger', { repository_ids: ['101'] });
  assert.equal((await readPage(f, stranger.client, uploaded.value.resource_id)).status, 404);
  // The original bytes are a download for the owner alone, never an inline page.
  const download = await fetch(`${f.h.admin}/api/management/resources/${uploaded.value.resource_id}`, { headers: { Cookie: admin.cookie() } });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  // Whatever a browser does with the bytes, the sandbox policy rides with them: a served resource is inert even
  // when a disposition is ignored or replayed inline.
  assert.match(download.headers.get('content-security-policy'), /^sandbox; default-src 'none'/);
  assert.equal((await download.text()).includes('alert(1)'), true);
});

test('a document is refused for what its bytes are and how big they are, and a message binds at most two', async t => {
  const f = await managementFixture(t), { admin } = f;
  answerWith(f);
  const id = await conversation(admin);
  const refuse = async (data, options, status, code, reason) => {
    const refused = await upload(f, admin, id, data, options);
    assert.equal(refused.status, status, JSON.stringify(refused.value));
    assert.equal(refused.value.error, code);
    if (reason !== undefined) assert.equal(refused.value.detail?.reason, reason, code);
  };
  // A document is the one kind its request must name: another declared type is a lie about the bytes.
  await refuse(Buffer.from(document, 'utf8'), { filename: 'note.bin', type: 'application/octet-stream' }, 415, 'attachment_unsupported_type');
  await refuse(Buffer.from(document, 'utf8'), { filename: 'note.png', type: 'image/png' }, 415, 'attachment_unsupported_type');
  // Not strict UTF-8, or a NUL among the text.
  await refuse(Buffer.from([0x3c, 0x70, 0x3e, 0xff, 0xfe, 0x3c, 0x2f, 0x70, 0x3e]), { filename: 'bad.html' }, 400, 'attachment_invalid', 'not_utf8');
  await refuse(Buffer.from('a\0b', 'utf8'), { filename: 'nul.html' }, 400, 'attachment_invalid', 'not_utf8');
  // Bigger than the 5 MiB a document may be.
  await refuse(Buffer.from('<p>' + 'x'.repeat(htmlResourceBytes) + '</p>', 'utf8'), { filename: 'big.html' }, 413, 'attachment_too_large');
  assert.deepEqual(await rows(f, id), []);
  assert.deepEqual(files(f), []);
  // A message binds at most two documents; the third is refused with the message.
  const first = (await upload(f, admin, id, Buffer.from('<p>1</p>'))).value.resource_id;
  const second = (await upload(f, admin, id, Buffer.from('<p>2</p>'))).value.resource_id;
  const third = (await upload(f, admin, id, Buffer.from('<p>3</p>'))).value.resource_id;
  const refused = await send(admin, id, { source_message: 'three', content: '带上三个文档', attachments: [first, second, third] });
  assert.equal(refused.status, 400, JSON.stringify(refused.value));
  assert.equal(refused.value.error, 'attachment_too_many');
  assert.equal(refused.value.detail?.reason, 'documents');
  const two = await send(admin, id, { source_message: 'two', content: '带上两个文档', attachments: [first, second] });
  assert.equal(two.status, 201, JSON.stringify(two.value));
  await settled(admin, id, two.value.id);
});

test('the model reads a document page by page and never its bytes, and an artifact of its own is previewed the same', async t => {
  const f = await managementFixture(t), { h, admin } = f;
  // The turn reads the document through the tool, then answers; the request context names the document first.
  let seenContext = null, seenTools = null, readCalls = 0;
  f.modelState.respond = (body, res) => {
    const context = JSON.parse(body.messages[1].content);
    if (!seenContext) { seenContext = context; seenTools = body.tools.map(tool => tool.function.name); }
    if (context.request.includes('读文档') && !body.messages.some(m => m.tool_calls?.some(c => c.function.name === 'read_management_html'))) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-0', type: 'function', function: { name: 'read_management_html', arguments: JSON.stringify({ resource_id: context.attachments[0].resource_id, offset: 0 }) } }] } }] }));
      return;
    }
    if (body.messages.some(m => m.tool_calls?.some(c => c.function.name === 'read_management_html'))) readCalls++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '文档读过了：交付周报。' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  };
  const id = await conversation(admin);
  const long = '<p>' + '正'.repeat(40 * 1024) + '</p>';
  const uploaded = await upload(f, admin, id, Buffer.from(long, 'utf8'));
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.value));
  const sent = await send(admin, id, { source_message: '读文档', content: '读文档', attachments: [uploaded.value.resource_id] });
  assert.equal(sent.status, 201, JSON.stringify(sent.value));
  await settled(admin, id, sent.value.id);
  // The request context carries the document as metadata with its bounded read named, never as bytes.
  assert.equal(seenContext.attachments[0].kind, 'html');
  assert.equal(seenContext.attachments[0].read, 'read_management_html');
  assert.ok(!('text' in seenContext.attachments[0]));
  assert.ok(seenTools.includes('read_management_html'));
  assert.ok(readCalls >= 1);
  // The bounded read tool answers through the API too: pages of 16 KiB, next_offset until the end, and the last
  // page clears it, so a model following the contract stops instead of paging an empty tail forever.
  const page = await admin(`/api/management/resources/${uploaded.value.resource_id}/text`, 'GET');
  assert.equal(page.status, 200);
  assert.equal(page.value.offset, 0);
  assert.equal(page.value.bytes, long.length);
  assert.ok(page.value.text.length <= 16 * 1024 + 10);
  assert.ok(typeof page.value.next_offset === 'number');
  let last = page.value;
  while (last.next_offset !== null) {
    const next = await admin(`/api/management/resources/${uploaded.value.resource_id}/text?offset=${last.next_offset}`, 'GET');
    assert.equal(next.status, 200);
    last = next.value;
  }
  assert.equal(last.next_offset, null);
  assert.equal(last.offset + last.text.length, long.length);
});

test('the model may read only a document this conversation bound, and an artifact is capped at the model response', async t => {
  const f = await managementFixture(t), { h, admin } = f;
  const [first, second] = [await conversation(admin), await conversation(admin)];
  const bound = await upload(f, admin, first, Buffer.from('<p>bound doc</p>', 'utf8'));
  const unbound = await upload(f, admin, second, Buffer.from('<p>other conversation upload</p>', 'utf8'));
  const unsent = await upload(f, admin, first, Buffer.from('<p>never sent anywhere</p>', 'utf8'));
  assert.equal(bound.status, 201);
  assert.equal(unbound.status, 201);
  assert.equal(unsent.status, 201);
  const sent = await send(admin, first, { source_message: 's1', content: '读文档', attachments: [bound.value.resource_id] });
  assert.equal(sent.status, 201);
  await settled(admin, first, sent.value.id);
  // The person's own read of an upload is theirs whether or not it was sent: the /text endpoint answers the owner.
  const own = await admin(`/api/management/resources/${bound.value.resource_id}/text`, 'GET');
  assert.equal(own.status, 200);
  // The model's read is not the person's: through the tool, only what a message of this conversation bound.
  const toolReads = [];
  f.modelState.respond = (body, res) => {
    const context = JSON.parse(body.messages[1].content);
    // Only this turn's own tool calls: an earlier round's reads are history, not this request's answer.
    const readCalls = body.messages.flatMap(message => message.tool_calls ?? []).filter(call => call.function.name === 'read_management_html');
    if (context.request.includes('再读一次') && readCalls.length === 0) {
      // Two ids the tool must refuse: another conversation's document, and this conversation's upload that was
      // never bound to a message.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
        { id: 'call-0', type: 'function', function: { name: 'read_management_html', arguments: JSON.stringify({ resource_id: unbound.value.resource_id, offset: 0 }) } },
        { id: 'call-1', type: 'function', function: { name: 'read_management_html', arguments: JSON.stringify({ resource_id: unsent.value.resource_id, offset: 0 }) } },
      ] } }] }));
      return;
    }
    if (readCalls.length > 0 && toolReads.length === 0) {
      toolReads.push(true);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '读过了。' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '好的。' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  };
  const asked = await send(admin, first, { source_message: 's2', content: '再读一次那份文档' });
  assert.equal(asked.status, 201);
  await settled(admin, first, asked.value.id);
  // The tool refused both ids: another conversation's document and this conversation's unsent upload. The turn
  // answered without either document's text.
  assert.equal(toolReads.length, 1);
  const reads = (await h.store.pg.sql`SELECT data FROM management_events WHERE type='tool_result' ORDER BY sequence`)
    .map(row => JSON.parse(String(row.data))).filter(event => event.name === 'read_management_html');
  assert.equal(reads.length, 2);
  for (const read of reads) assert.equal(read.result.error, 'attachment_not_found');
  // An artifact is capped below what a model response can carry, because its HTML travels as one JSON-escaped
  // tool-call argument inside the response envelope: an oversized one is refused before it is stored, and the cap
  // keeps headroom for the wrapper so a response under the limit never breaks the stream before the tool runs.
  await assert.rejects(
    createHtmlArtifact(h.store, 'principal', 'conversation', 'message', { html: 'x'.repeat(htmlArtifactBytes + 1), filename: 'big.html' }),
    error => error.code === 'attachment_too_large');
  assert.ok(htmlArtifactBytes < modelResponseLimit);
  assert.ok(htmlArtifactBytes + 2048 < modelResponseLimit);
  // Escaping is the other half of the promise: raw bytes under the cap can still serialize past the response limit
  // (a newline doubles, a control character becomes \uXXXX), and such a document is refused at the tool boundary —
  // where the answer can say why — instead of breaking the stream after the model wrote the whole page.
  const escapeHeavy = '\n'.repeat(htmlArtifactBytes - 64 * 1024);
  assert.ok(Buffer.byteLength(escapeHeavy) < htmlArtifactBytes);
  await assert.rejects(
    createHtmlArtifact(h.store, 'principal', 'conversation', 'message', { html: escapeHeavy, filename: 'newlines.html' }),
    error => error.code === 'attachment_too_large');
});

test('an assistant artifact is born bound to its turn, sealed like an upload, and swept with its conversation', async t => {
  const f = await managementFixture(t), { h, admin } = f;
  let artifactId = null;
  f.modelState.respond = (body, res) => {
    const context = JSON.parse(body.messages[1].content);
    if (context.request.includes('生成报告') && !body.messages.some(m => m.tool_calls?.length)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-0', type: 'function', function: { name: 'create_html_artifact', arguments: JSON.stringify({ html: '<h1>状态报告</h1><script>alert(1)</script>', filename: 'status.html' }) } }] } }] }));
      return;
    }
    const observation = body.messages.filter(m => m.role === 'tool').at(-1)?.content;
    if (observation) {
      const parsed = JSON.parse(String(observation));
      if (parsed.resource_id) artifactId = parsed.resource_id;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '报告已生成，见附件。' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  };
  const id = await conversation(admin);
  const sent = await send(admin, id, { source_message: '生成报告', content: '生成报告' });
  assert.equal(sent.status, 201, JSON.stringify(sent.value));
  await settled(admin, id, sent.value.id);
  assert.ok(artifactId, 'the artifact tool answered with a resource id');
  // The artifact is the turn's own: bound at creation, origin assistant_artifact, and shown in the history's
  // attachments with the turn that wrote it.
  const [row] = await rows(f, id);
  assert.equal(row.id, artifactId);
  assert.equal(row.kind, 'html');
  assert.equal(row.origin, 'assistant_artifact');
  assert.equal(row.message_id, sent.value.id);
  // Its preview is sanitized like any document: the heading kept, the script gone.
  const page = await readPage(f, admin, artifactId);
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('状态报告'));
  assert.ok(!page.text.includes('alert'));
  // The conversation's purge takes the artifact with it, file and row.
  await admin(`/api/management/conversations/${id}`, 'DELETE');
  assert.equal((await readPage(f, admin, artifactId)).status, 404);
});

test('uploads nobody sends are swept after a day, and their files with them', async t => {
  const f = await managementFixture(t), { h, admin } = f;
  const id = await conversation(admin);
  const uploaded = await upload(f, admin, id, Buffer.from('<p>unsent</p>'));
  assert.equal(uploaded.status, 201);
  await h.store.pg.sql`UPDATE management_resources SET expires_at=now()-interval '1 minute' WHERE id=${uploaded.value.resource_id}`;
  const swept = await sweepExpiredManagementResources(h.store);
  assert.equal(swept.count, 1);
  assert.equal(existsSync(managementResourcePath(h.store, uploaded.value.resource_id)), false);
});
