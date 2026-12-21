// Console image attachments of the management assistant (#56, sections 3.1 and 3.2): what an upload is checked for, how
// its bytes are kept, who may read or remove it, what a message binds, what a deletion and the expiry sweep remove, and
// what the model is shown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { managementFixture, settled } from '../../../fixtures/management-fixture.mjs';
import { conversationUnboundLimit, imageDimensions, imagePixelLimit, imageSideLimit, managementResourcePath, principalUnboundLimit, storedLimit,
  sweepExpiredManagementResources } from '../../../../dist/management/resources.js';
import { recoverConversationPurges } from '../../../../dist/management/purge.js';

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const chunk = (type, data) => { const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length, 0); out.write(type, 4, 'latin1'); data.copy(out, 8); return out; };
const pngEndChunk = Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from('IEND', 'latin1'), Buffer.from([0xae, 0x42, 0x60, 0x82])]);
/** A PNG whose header announces `width` × `height` and whose IDAT carries `filler`: any size a test needs, with the chunks
 *  a whole PNG has (57 bytes of its own). Nothing is decoded, so the pixels are never read. */
const pngSized = (width, height, filler = Buffer.alloc(0)) => {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([pngSignature, chunk('IHDR', ihdr), chunk('IDAT', filler), pngEndChunk]);
};
const png = (filler = Buffer.alloc(0)) => pngSized(1, 1, filler);
/** A JPEG whose first frame header announces `width` × `height`, and which ends with the end marker a whole JPEG has. */
const jpegImage = (width = 2, height = 2) => {
  const app0 = Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0', 'latin1'), Buffer.alloc(9)]);
  const frame = Buffer.alloc(13);
  frame.writeUInt16BE(0xffc0, 0); frame.writeUInt16BE(11, 2); frame[4] = 8;
  frame.writeUInt16BE(height, 5); frame.writeUInt16BE(width, 7); frame[9] = 1; frame[10] = 1; frame[11] = 0x11;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, frame, Buffer.from([0xff, 0xd9])]);
};
const jpeg = jpegImage();
/** The same JPEG with fill bytes before its frame header, which the format allows. */
const jpegWithFillBytes = (() => { const out = jpegImage(11, 13); return Buffer.concat([out.subarray(0, 20), Buffer.from([0xff, 0xff]), out.subarray(20)]); })();
/** A JPEG whose scan starts before any frame header: nothing in it says how large it is. */
const jpegScanFirst = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08]), Buffer.alloc(6), Buffer.from([0xff, 0xd9])]);
/** A whole JPEG with no frame header at all: nothing in it says how large it is. */
const jpegWithoutSize = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0', 'latin1'), Buffer.alloc(9), Buffer.from([0xff, 0xd9])]);
/** A RIFF container: the chunk kind and its payload, with both lengths the format requires. */
const riff = (kind, payload) => {
  const out = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBP', 'latin1'),
    Buffer.from(kind, 'latin1'), Buffer.alloc(4), payload]);
  out.writeUInt32LE(out.length - 8, 4); out.writeUInt32LE(payload.length, 16);
  return out;
};
/** A lossy WebP: the start code, then 14 bits of width and 14 bits of height. */
const webpImage = (width = 2, height = 2) => {
  const frame = Buffer.alloc(16);
  frame[3] = 0x9d; frame[4] = 0x01; frame[5] = 0x2a; frame.writeUInt16LE(width & 0x3fff, 6); frame.writeUInt16LE(height & 0x3fff, 8);
  return riff('VP8 ', frame);
};
/** A lossless WebP: the signature byte, then 14 bits of width minus one and 14 bits of height minus one. */
const webpLossless = (width, height) => {
  const payload = Buffer.alloc(10);
  payload[0] = 0x2f; payload.writeUInt32LE(((height - 1) << 14) | (width - 1), 1);
  return riff('VP8L', payload);
};
/** An extended WebP: four flag bytes, then the canvas size minus one in three bytes each. */
const webpExtended = (width, height) => {
  const payload = Buffer.alloc(10);
  payload.writeUIntLE(width - 1, 4, 3); payload.writeUIntLE(height - 1, 7, 3);
  return riff('VP8X', payload);
};
const webp = webpImage();
/** A whole WebP whose VP8 payload has no start code: nothing in it says how large it is. */
const webpWithoutSize = (() => { const out = webpImage(); out[23] = 0; out[24] = 0; out[25] = 0; return out; })();
const gif = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(12), Buffer.from([0x3b])]);
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><script>alert(1)</script></svg>', 'utf8');
const MiB = 1024 * 1024;

const conversation = async (client, scope = 'project:101') => (await client('/api/management/conversations', 'POST', { scope })).value.conversation.id;
const upload = async (f, client, id, data, { filename = 'shot.png', type = 'image/png' } = {}) => {
  let response;
  try {
    response = await fetch(`${f.h.admin}/api/management/conversations/${id}/resources?filename=${encodeURIComponent(filename)}`, {
      method: 'POST', headers: { 'Content-Type': type, Cookie: client.cookie(), 'X-CSRF-Token': client.csrf() }, body: data });
  } catch (error) {
    const cause = error.cause;
    throw new Error(`the upload of ${filename} (${data.length} bytes) failed: ${cause?.code ?? cause?.message ?? error.message}`);
  }
  return { status: response.status, value: await response.json().catch(() => null), headers: response.headers };
};
const read = async (f, client, resource) => {
  const response = await fetch(`${f.h.admin}/api/management/resources/${resource}`, { headers: { Cookie: client.cookie() } });
  return { status: response.status, headers: response.headers, data: response.status === 200 ? Buffer.from(await response.arrayBuffer()) : null, value: response.status === 200 ? null : await response.json().catch(() => null) };
};
const remove = async (f, client, resource) => {
  const response = await fetch(`${f.h.admin}/api/management/resources/${resource}`, { method: 'DELETE', headers: { Cookie: client.cookie(), 'X-CSRF-Token': client.csrf() } });
  return { status: response.status, value: response.status === 204 ? null : await response.json().catch(() => null) };
};
const send = (client, id, body) => client(`/api/management/conversations/${id}/messages`, 'POST', body);
/** The fixture model answers with `text` and no tool call, so a turn that is not the subject of a test ends at once. */
const answerWith = (f, text = '好的。') => {
  f.modelState.respond = (body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  };
};
const rows = async (f, id) => (await f.h.store.pg.sql`SELECT * FROM management_resources WHERE conversation_id=${id} ORDER BY created_at,id`).map(row => ({ ...row }));
const files = f => existsSync(f.h.store.managementResourcesDir) ? readdirSync(f.h.store.managementResourcesDir, { recursive: true }).filter(name => name.endsWith('.enc')) : [];
/** One refusal, told apart by its status, its code and, when it names one, the reason in `detail`. */
const refusedUpload = async (f, client, id, data, options, status, code, reason) => {
  const refused = await upload(f, client, id, data, options);
  assert.equal(refused.status, status, code);
  assert.equal(refused.value.error, code);
  if (reason !== undefined) assert.equal(refused.value.detail?.reason, reason, code);
  return refused;
};
/** An unbound row that only counts towards what may be stored: the sums are of rows, and no file is written for this one. */
const counted = async (f, id, bytes) => {
  const [owner] = await f.h.store.pg.sql`SELECT principal_id,tenant_id FROM management_conversations WHERE id=${id}`;
  await f.h.store.pg.sql`INSERT INTO management_resources(id,conversation_id,principal_id,tenant_id,origin,kind,filename,mime,bytes,sha256,state,metadata,expires_at)
    VALUES(${randomUUID()},${id},${owner.principal_id},${owner.tenant_id},'user_upload','image','counted.png','image/png',${bytes},${'0'.repeat(64)},'ready','{}'::jsonb,now()+interval '24 hours')`;
};

test('an uploaded image is sealed under its id, read back by its owner, and bound to the message that sends it', async t => {
  const f = await managementFixture(t), { h, admin } = f, store = h.store;
  answerWith(f);
  const id = await conversation(admin);
  const image = png(Buffer.from('launchpad-attachment-fixture', 'utf8'));
  const uploaded = await upload(f, admin, id, image, { filename: '截图 01.png' });
  assert.equal(uploaded.status, 201);
  const resource = uploaded.value.resource_id;
  assert.match(resource, /^[a-f0-9]{48}$/);
  assert.deepEqual({ kind: uploaded.value.kind, mime: uploaded.value.mime, filename: uploaded.value.filename, bytes: uploaded.value.bytes, state: uploaded.value.state },
    { kind: 'image', mime: 'image/png', filename: '截图 01.png', bytes: image.length, state: 'ready' });

  // The row says what the bytes are and when an upload nobody sends goes; it is not bound to a message yet.
  const [row] = await rows(f, id);
  const [owner] = await store.pg.sql`SELECT principal_id,tenant_id FROM management_conversations WHERE id=${id}`;
  assert.equal(row.conversation_id, id);
  assert.equal(row.message_id, null);
  assert.equal(row.principal_id, owner.principal_id);
  assert.equal(row.tenant_id, owner.tenant_id);
  assert.equal(row.origin, 'user_upload');
  assert.equal(row.kind, 'image');
  assert.equal(row.state, 'ready');
  assert.equal(row.bytes, image.length);
  assert.equal(row.sha256, createHash('sha256').update(image).digest('hex'));
  assert.ok(new Date(row.expires_at).getTime() > Date.now() + 23 * 3600_000);

  // The file is named by the id alone and holds no plaintext of the image.
  const path = managementResourcePath(store, resource);
  assert.equal(path, join(store.managementResourcesDir, resource.slice(0, 2), resource + '.enc'));
  const sealed = readFileSync(path);
  assert.equal(sealed.includes(pngSignature), false);
  assert.equal(sealed.includes(Buffer.from('launchpad-attachment-fixture')), false);
  assert.deepEqual(store.secrets.openBytes(sealed, 'management-resource-data:' + resource), image);
  assert.throws(() => store.secrets.openBytes(sealed, 'management-resource-data:' + '0'.repeat(48)));

  // A name that is a path is only ever a display name: no directory of the data directory is named after it.
  const named = await upload(f, admin, id, image, { filename: '../../etc/passwd' });
  assert.equal(named.status, 201);
  assert.doesNotMatch(named.value.filename, /[/\\]/);
  assert.equal(named.value.filename.startsWith('.'), false);
  assert.equal(existsSync(join(store.managementResourcesDir, 'passwd')), false);
  assert.equal(existsSync(join(store.managementResourcesDir, '..', 'passwd')), false);

  // The owner reads the bytes with the headers a private image needs.
  const readBack = await read(f, admin, resource);
  assert.equal(readBack.status, 200);
  assert.deepEqual(readBack.data, image);
  assert.equal(readBack.headers.get('content-type'), 'image/png');
  assert.match(readBack.headers.get('content-disposition'), /^inline; filename="[^"]*"; filename\*=UTF-8''%E6%88%AA%E5%9B%BE%2001\.png$/);
  assert.equal(readBack.headers.get('cache-control'), 'private, no-store');
  assert.equal(readBack.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(readBack.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(readBack.headers.get('cross-origin-resource-policy'), 'same-origin');

  // Sending binds it to the message, in the message's own transaction; the history names it by id, name, type and size.
  const sent = await send(admin, id, { source_message: 'with-image', content: '这张图里有什么？', attachments: [resource] });
  assert.equal(sent.status, 201, JSON.stringify(sent.value));
  await settled(admin, id, sent.value.id);
  const [bound] = await rows(f, id);
  assert.equal(bound.message_id, sent.value.id);
  const history = (await admin(`/api/management/conversations/${id}/events`)).value.messages.find(message => message.id === sent.value.id);
  assert.deepEqual(history.attachments, [{ resource_id: resource, name: '截图 01.png', mime: 'image/png', bytes: image.length }]);
  assert.deepEqual(history.input, { source_message: 'with-image', content: '这张图里有什么？', attachments: [resource] });
  // The type is decided by the bytes: a PNG called a JPEG, with nothing declared, is a PNG.
  const disguised = await upload(f, admin, id, image, { filename: 'photo.jpg', type: 'application/octet-stream' });
  assert.equal(disguised.value.mime, 'image/png');
  // Each accepted format is stored as what its bytes say.
  for (const [data, mime] of [[jpeg, 'image/jpeg'], [webp, 'image/webp']]) {
    const typed = await upload(f, admin, id, data, { filename: 'picture', type: 'application/octet-stream' });
    assert.equal(typed.status, 201, JSON.stringify(typed.value));
    assert.equal(typed.value.mime, mime);
    assert.equal((await read(f, admin, typed.value.resource_id)).headers.get('content-type'), mime);
  }
});

test('an upload is refused for what its bytes are, and the body over the cap is answered without being read to its end', async t => {
  const f = await managementFixture(t), { h, admin } = f;
  const id = await conversation(admin);
  const image = png(Buffer.from('refusal-fixture', 'utf8'));
  const refuse = (data, options, status, code, reason) => refusedUpload(f, admin, id, data, options, status, code, reason);
  // Not one of the three image formats: SVG and GIF are refused whatever they are called.
  await refuse(svg, { filename: 'diagram.svg', type: 'image/svg+xml' }, 415, 'attachment_unsupported_type');
  await refuse(gif, { filename: 'anim.gif', type: 'image/gif' }, 415, 'attachment_unsupported_type');
  await refuse(svg, { filename: 'diagram.png', type: 'image/png' }, 415, 'attachment_unsupported_type');
  await refuse(Buffer.from('just text, not a picture', 'utf8'), { filename: 'notes.txt', type: 'text/plain' }, 415, 'attachment_unsupported_type');
  // The declared type disagrees with the bytes.
  await refuse(image, { filename: 'shot.jpg', type: 'image/jpeg' }, 400, 'attachment_invalid', 'declared_mismatch');
  await refuse(jpeg, { filename: 'shot.png', type: 'image/png' }, 400, 'attachment_invalid', 'declared_mismatch');
  // A header alone is not an image: nothing, a truncated PNG, a JPEG without its end marker, a WebP shorter than it says.
  await refuse(Buffer.alloc(0), { filename: 'empty.png' }, 400, 'attachment_invalid', 'empty');
  await refuse(image.subarray(0, image.length - 12), { filename: 'cut.png' }, 400, 'attachment_invalid', 'incomplete');
  await refuse(jpeg.subarray(0, jpeg.length - 2), { filename: 'cut.jpg', type: 'image/jpeg' }, 400, 'attachment_invalid', 'incomplete');
  await refuse(webp.subarray(0, webp.length - 8), { filename: 'cut.webp', type: 'image/webp' }, 400, 'attachment_invalid', 'incomplete');
  // The cap is the server's own: a body over it is refused, and the harness's 2 KiB JSON body limit has nothing to do with it.
  await refuse(png(Buffer.alloc(10 * MiB)), { filename: 'big.png' }, 413, 'attachment_too_large');
  await refuse(png(Buffer.alloc(10 * MiB + 1 - 57)), { filename: 'over.png' }, 413, 'attachment_too_large');
  // A refusal wrote neither a row nor a file.
  assert.deepEqual(await rows(f, id), []);
  assert.deepEqual(files(f), []);

  // A body that passes the cap while it is still open is answered as soon as it does, without waiting for the rest.
  const whole = png(Buffer.alloc(12 * MiB)), cut = 11 * MiB;
  let release; const gate = new Promise(resolve => { release = resolve; });
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(whole.subarray(0, cut));
      gate.then(() => { try { controller.enqueue(whole.subarray(cut)); controller.close(); } catch { /* The server dropped the connection. */ } });
    },
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('the upload was not answered before its body ended')), 8000);
  let response;
  try {
    response = await fetch(`${h.admin}/api/management/conversations/${id}/resources?filename=streamed.png`, {
      method: 'POST', headers: { 'Content-Type': 'image/png', Cookie: admin.cookie(), 'X-CSRF-Token': admin.csrf() }, body, duplex: 'half', signal: controller.signal });
  } finally { clearTimeout(timeout); release(); }
  assert.equal(response.status, 413);
  assert.equal((await response.json()).error, 'attachment_too_large');
  assert.deepEqual(await rows(f, id), []);
  assert.deepEqual(files(f), []);
});

test('the pixel size a header announces is bounded, and a picture at the boundary is accepted', async t => {
  const f = await managementFixture(t), { admin } = f;
  const id = await conversation(admin);
  assert.equal(imagePixelLimit, 40_000_000);
  assert.equal(imageSideLimit, 12_000);
  // One side past the longest side the design allows, and a picture whose sides are within it but whose pixels are not.
  const long = await refusedUpload(f, admin, id, pngSized(12001, 1), { filename: 'long.png' }, 413, 'attachment_too_large', 'dimensions');
  assert.deepEqual(long.value.detail, { reason: 'dimensions', width: 12001, height: 1 });
  const wide = await refusedUpload(f, admin, id, pngSized(8000, 6000), { filename: 'wide.png' }, 413, 'attachment_too_large', 'dimensions');
  assert.deepEqual(wide.value.detail, { reason: 'dimensions', width: 8000, height: 6000 });
  // The largest picture that fits: the longest side at its limit, and every row within the pixel limit.
  const edge = await upload(f, admin, id, pngSized(imageSideLimit, 3333), { filename: 'edge.png' });
  assert.equal(edge.status, 201, JSON.stringify(edge.value));
  // A lossless WebP is read the same way, from the bits its own header carries.
  const lossless = await upload(f, admin, id, webpLossless(4, 4), { filename: 'lossless.webp', type: 'image/webp' });
  assert.equal(lossless.status, 201, JSON.stringify(lossless.value));
  // A whole file whose size cannot be read is refused rather than kept: a WebP without its start code, a JPEG with no frame header.
  await refusedUpload(f, admin, id, webpWithoutSize, { filename: 'sizeless.webp', type: 'image/webp' }, 400, 'attachment_invalid', 'unreadable_dimensions');
  await refusedUpload(f, admin, id, jpegWithoutSize, { filename: 'sizeless.jpg', type: 'image/jpeg' }, 400, 'attachment_invalid', 'unreadable_dimensions');
  // Only the accepted pictures left a row and a file.
  assert.deepEqual((await rows(f, id)).map(row => row.id).sort(), [edge.value.resource_id, lossless.value.resource_id].sort());
  assert.equal(files(f).length, 2);
});

test('the size a header announces is read for every accepted format, and never guessed', async t => {
  assert.deepEqual(imageDimensions(pngSized(7, 9), 'image/png'), { width: 7, height: 9 });
  assert.deepEqual(imageDimensions(jpegImage(11, 13), 'image/jpeg'), { width: 11, height: 13 });
  assert.deepEqual(imageDimensions(jpegWithFillBytes, 'image/jpeg'), { width: 11, height: 13 });
  assert.deepEqual(imageDimensions(webpImage(17, 19), 'image/webp'), { width: 17, height: 19 });
  assert.deepEqual(imageDimensions(webpLossless(23, 29), 'image/webp'), { width: 23, height: 29 });
  assert.deepEqual(imageDimensions(webpExtended(31, 37), 'image/webp'), { width: 31, height: 37 });
  // Nothing is decoded and nothing is assumed: a header that does not say is not a size.
  assert.equal(imageDimensions(Buffer.alloc(8), 'image/png'), null);
  assert.equal(imageDimensions(jpegWithoutSize, 'image/jpeg'), null);
  assert.equal(imageDimensions(jpegScanFirst, 'image/jpeg'), null);
  assert.equal(imageDimensions(webpWithoutSize, 'image/webp'), null);
});

test('what may be stored is counted per conversation, per person and in all, under one lock', async t => {
  const f = await managementFixture(t), { h, admin, member } = f, sql = h.store.pg.sql;
  answerWith(f);
  const mine = await conversation(admin), second = await conversation(admin);
  const stranger = await member('stranger', { repository_ids: ['101'] }), theirs = await conversation(stranger.client);
  const image = png(Buffer.from('quota-fixture', 'utf8'));
  assert.equal(conversationUnboundLimit, 100 * MiB);
  assert.equal(principalUnboundLimit, 200 * MiB);
  assert.equal(storedLimit, 1024 * MiB);
  const storedRows = async () => Number((await sql`SELECT count(*)::int AS n FROM management_resources`)[0].n);

  // 1. A conversation may hold 100 MiB of uploads nobody sent: the picture that would pass it is refused and leaves nothing.
  await counted(f, mine, conversationUnboundLimit - image.length + 1);
  await refusedUpload(f, admin, mine, image, { filename: 'over-conversation.png' }, 413, 'attachment_quota_exceeded', 'conversation');
  assert.equal(await storedRows(), 1);
  assert.deepEqual(files(f), []);
  // What a message carries is not waiting to be sent: with those bytes bound, the conversation has room again.
  const sent = await send(admin, mine, { source_message: 'bound', content: '已发送' });
  assert.equal(sent.status, 201, JSON.stringify(sent.value));
  await settled(admin, mine, sent.value.id);
  await sql`UPDATE management_resources SET message_id=${sent.value.id} WHERE conversation_id=${mine}`;
  const roomy = await upload(f, admin, mine, image, { filename: 'roomy.png' });
  assert.equal(roomy.status, 201, JSON.stringify(roomy.value));
  await sql`DELETE FROM management_resources`;

  // 2. A person may hold 200 MiB of uploads nobody sent, across all of their conversations.
  const filesBefore = files(f).length;
  await counted(f, second, principalUnboundLimit - image.length + 1);
  await refusedUpload(f, admin, mine, image, { filename: 'over-principal.png' }, 413, 'attachment_quota_exceeded', 'principal');
  assert.equal(await storedRows(), 1);
  assert.equal(files(f).length, filesBefore);
  await sql`DELETE FROM management_resources`;

  // 3. Everything stored, whoever uploaded it, is bounded at 1 GiB.
  await counted(f, theirs, storedLimit - image.length + 1);
  await refusedUpload(f, admin, mine, image, { filename: 'over-stored.png' }, 413, 'attachment_quota_exceeded', 'stored');
  assert.equal(await storedRows(), 1);
  assert.equal(files(f).length, filesBefore);
  await sql`DELETE FROM management_resources`;

  // 4. Uploads that arrive together are counted one after the other: with room for exactly one picture, one is kept.
  await counted(f, mine, conversationUnboundLimit - image.length);
  const together = await Promise.all([
    upload(f, admin, mine, image, { filename: 'first.png' }), upload(f, admin, mine, image, { filename: 'second.png' })]);
  assert.deepEqual(together.map(answer => answer.status).sort(), [201, 413]);
  assert.equal(together.find(answer => answer.status === 413).value.detail.reason, 'conversation');
  assert.equal(await storedRows(), 2);
  assert.equal(files(f).length, filesBefore + 1);
});

test('a message binds at most 8 images and 30 MiB, and a refusal takes the message with it', async t => {
  const f = await managementFixture(t), { admin } = f;
  answerWith(f);
  const id = await conversation(admin);
  const small = async count => Promise.all(Array.from({ length: count }, () => upload(f, admin, id, png(Buffer.from('small', 'utf8')))));
  const messageCount = async () => Number((await f.h.store.pg.sql`SELECT count(*)::int AS n FROM management_messages WHERE conversation_id=${id}`)[0].n);

  const eight = await small(8);
  const first = await send(admin, id, { source_message: 'eight', content: '八张图', attachments: eight.map(item => item.value.resource_id) });
  assert.equal(first.status, 201);
  await settled(admin, id, first.value.id);
  assert.equal((await rows(f, id)).filter(row => row.message_id === first.value.id).length, 8);

  // The ninth image of one message is refused, and no message is left behind.
  const nine = await small(9);
  const refused = await send(admin, id, { source_message: 'nine', content: '九张图', attachments: nine.map(item => item.value.resource_id) });
  assert.equal(refused.status, 400);
  assert.equal(refused.value.error, 'attachment_too_many');
  assert.equal(await messageCount(), 1);
  assert.equal((await rows(f, id)).filter(row => row.message_id === null).length, 9);

  // The same id twice is one image.
  const twice = await small(1);
  const second = await send(admin, id, { source_message: 'twice', content: '同一张', attachments: [twice[0].value.resource_id, twice[0].value.resource_id] });
  assert.equal(second.status, 201);
  await settled(admin, id, second.value.id);
  assert.equal((await rows(f, id)).filter(row => row.message_id === second.value.id).length, 1);

  // Four images of 8 MiB are past the 30 MiB a message may carry; three of them are 24 MiB and may.
  const large = [];
  for (let i = 0; i < 4; i++) large.push((await upload(f, admin, id, png(Buffer.alloc(8 * MiB)), { filename: `large-${i}.png` })).value.resource_id);
  const heavy = await send(admin, id, { source_message: 'heavy', content: '四张大图', attachments: large });
  assert.equal(heavy.status, 400);
  assert.equal(heavy.value.error, 'attachment_too_many');
  assert.equal(await messageCount(), 2);
  const lighter = await send(admin, id, { source_message: 'lighter', content: '三张大图', attachments: large.slice(0, 3) });
  assert.equal(lighter.status, 201);
  await settled(admin, id, lighter.value.id);
  assert.equal(Number((await f.h.store.pg.sql`SELECT sum(bytes)::bigint AS n FROM management_resources WHERE message_id=${lighter.value.id}`)[0].n), 3 * (8 * MiB + 57));
});

test('a message binds only what its sender uploaded for that conversation and no message bound yet', async t => {
  const f = await managementFixture(t), { member } = f;
  answerWith(f);
  const owner = await member('owner', { repository_ids: ['101'] }), other = await member('other', { repository_ids: ['101'] });
  const mine = await conversation(owner.client), theirs = await conversation(other.client), second = await conversation(owner.client);
  const image = png(Buffer.from('binding-fixture', 'utf8'));
  const resource = (await upload(f, owner.client, mine, image)).value.resource_id;
  const refused = async (client, id, attachments, status, code) => {
    const answer = await send(client, id, { source_message: 'bind-' + code + '-' + attachments.join('-'), content: '看图', attachments });
    assert.equal(answer.status, status, code);
    assert.equal(answer.value.error, code);
  };
  // Somebody else's picture, a picture of another conversation of the same person, and one that does not exist.
  await refused(other.client, theirs, [resource], 404, 'attachment_not_found');
  await refused(owner.client, second, [resource], 404, 'attachment_not_found');
  await refused(owner.client, mine, ['0'.repeat(48)], 404, 'attachment_not_found');
  // The same picture twice in one message is the same picture: it is bound once.
  const twice = await send(owner.client, mine, { source_message: 'twice', content: '看图', attachments: [resource, resource] });
  assert.equal(twice.status, 201);
  await settled(owner.client, mine, twice.value.id);
  assert.equal((await rows(f, mine)).filter(row => row.message_id === twice.value.id).length, 1);
  // A picture already sent with a message cannot be sent with another one.
  await refused(owner.client, mine, [resource], 409, 'attachment_already_bound');
  // Only ids: a picture described by anything else is not a picture this server holds.
  const described = await send(owner.client, mine, { source_message: 'described', content: '看图', attachments: [{ resource_id: resource }] });
  assert.equal(described.status, 400);
  assert.equal(described.value.error, 'invalid_management_arguments');
  const linked = await send(owner.client, mine, { source_message: 'linked', content: '看图', attachments: ['https://example.com/shot.png'] });
  assert.equal(linked.status, 404);
  assert.equal(linked.value.error, 'attachment_not_found');
  // Words or a picture: a message with neither is not a message, and one with only a picture is.
  const nothing = await send(owner.client, mine, { source_message: 'nothing', content: '   ' });
  assert.equal(nothing.status, 400);
  assert.equal(nothing.value.error, 'one_management_input_required');
  const only = await upload(f, owner.client, second, image);
  const pictureOnly = await send(owner.client, second, { source_message: 'picture-only', content: '', attachments: [only.value.resource_id] });
  assert.equal(pictureOnly.status, 201);
  await settled(owner.client, second, pictureOnly.value.id);
  // A conversation that is deleted takes no picture.
  const gone = await conversation(owner.client);
  assert.equal((await owner.client(`/api/management/conversations/${gone}`, 'DELETE')).status, 204);
  const late = await upload(f, owner.client, gone, image);
  assert.equal(late.status, 404);
  assert.equal(late.value.error, 'conversation_not_found');
  const orphan = (await upload(f, owner.client, mine, image)).value.resource_id;
  assert.equal((await send(owner.client, gone, { source_message: 'to-gone', content: '看图', attachments: [orphan] })).status, 404);
  assert.equal((await rows(f, mine)).find(row => row.id === orphan).message_id, null);
});

test('only the owner reads or removes a picture, and only while its conversation is there', async t => {
  const f = await managementFixture(t), { h, admin, member } = f;
  answerWith(f);
  const owner = await member('owner', { repository_ids: ['101'] }), other = await member('other', { repository_ids: ['101'] });
  const id = await conversation(owner.client);
  const image = png(Buffer.from('owner-fixture', 'utf8'));
  const resource = (await upload(f, owner.client, id, image)).value.resource_id;
  const notFound = async answer => { assert.equal(answer.status, 404); assert.equal(answer.value.error, 'attachment_not_found'); };
  // Another person and an administrator alike: it is not found.
  await notFound(await read(f, other.client, resource));
  await notFound(await read(f, admin, resource));
  await notFound(await remove(f, other.client, resource));
  await notFound(await remove(f, admin, resource));
  // Nobody at all is asked to sign in.
  const anonymous = await fetch(`${h.admin}/api/management/resources/${resource}`);
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).error, 'login_required');
  assert.equal((await read(f, owner.client, resource)).status, 200);

  // An upload nobody sent is gone once its time is over, before the sweep has been near it.
  const stale = (await upload(f, owner.client, id, image)).value.resource_id;
  await h.store.pg.sql`UPDATE management_resources SET expires_at=now()-interval '1 minute' WHERE id=${stale}`;
  await notFound(await read(f, owner.client, stale));
  await notFound(await remove(f, owner.client, stale));
  await notFound(await send(owner.client, id, { source_message: 'stale', content: '看图', attachments: [stale] }));

  // Removing an upload that was never sent takes the row and the sealed file; one already sent stays with its message.
  const unbound = (await upload(f, owner.client, id, image)).value.resource_id;
  const path = managementResourcePath(h.store, unbound);
  assert.equal(existsSync(path), true);
  assert.equal((await remove(f, owner.client, unbound)).status, 204);
  assert.equal(existsSync(path), false);
  assert.equal((await rows(f, id)).some(row => row.id === unbound), false);
  await notFound(await remove(f, owner.client, unbound));
  const sent = await send(owner.client, id, { source_message: 'bound', content: '看图', attachments: [resource] });
  await settled(owner.client, id, sent.value.id);
  const bound = await remove(f, owner.client, resource);
  assert.equal(bound.status, 409);
  assert.equal(bound.value.error, 'attachment_bound');
  assert.equal(existsSync(managementResourcePath(h.store, resource)), true);
  assert.equal((await read(f, owner.client, resource)).status, 200);

  // A deleted conversation hides its pictures at once.
  assert.equal((await owner.client(`/api/management/conversations/${id}`, 'DELETE')).status, 204);
  await notFound(await read(f, owner.client, resource));
});

test('the sweep removes what was never sent and past its time, and files no row points at', async t => {
  const f = await managementFixture(t), { admin } = f, store = f.h.store, sql = store.pg.sql;
  answerWith(f);
  const id = await conversation(admin);
  const image = png(Buffer.from('sweep-fixture', 'utf8'));
  const expired = (await upload(f, admin, id, image)).value.resource_id;
  const fresh = (await upload(f, admin, id, image)).value.resource_id;
  const bound = (await upload(f, admin, id, image)).value.resource_id;
  const sent = await send(admin, id, { source_message: 'kept', content: '看图', attachments: [bound] });
  await settled(admin, id, sent.value.id);
  // A picture sent with a message stays with it for as long as the conversation lives, whatever its expiry said.
  await sql`UPDATE management_resources SET expires_at=now()-interval '2 hours' WHERE id=ANY(${[expired, bound]}::text[])`;
  // A file whose row never landed, an old one and one being written now.
  const root = store.managementResourcesDir, shard = join(root, 'ab');
  mkdirSync(shard, { recursive: true });
  const old = join(shard, 'a'.repeat(48) + '.enc'), young = join(shard, 'b'.repeat(48) + '.enc'), temporary = join(shard, 'c'.repeat(48) + '.enc.0123456789ab.tmp');
  for (const path of [old, young, temporary]) writeFileSync(path, 'sealed');
  const past = new Date(Date.now() - 48 * 3600_000);
  utimesSync(old, past, past); utimesSync(temporary, past, past);
  // A file of a picture that still has its row is not an orphan, however old it is.
  const kept = managementResourcePath(store, bound);
  utimesSync(kept, past, past);

  const swept = await sweepExpiredManagementResources(store);
  assert.deepEqual(swept, { count: 3, bytes: image.length + 12, failed: 0 });
  assert.deepEqual((await rows(f, id)).map(row => row.id).sort(), [fresh, bound].sort());
  assert.equal(existsSync(managementResourcePath(store, expired)), false);
  assert.equal(existsSync(kept), true);
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(temporary), false);
  assert.equal(existsSync(young), true);
  assert.equal(existsSync(managementResourcePath(store, fresh)), true);
  // Nothing is left to sweep, and the sweep is safe to repeat.
  assert.deepEqual(await sweepExpiredManagementResources(store), { count: 0, bytes: 0, failed: 0 });
});

test('deleting a conversation removes its pictures and their files, including one still being uploaded', async t => {
  const f = await managementFixture(t), { h, admin } = f, sql = h.store.pg.sql;
  answerWith(f);
  const id = await conversation(admin);
  const image = png(Buffer.from('purge-fixture', 'utf8'));
  const unbound = (await upload(f, admin, id, image)).value.resource_id;
  const bound = (await upload(f, admin, id, image)).value.resource_id;
  const sent = await send(admin, id, { source_message: 'with-image', content: '看图', attachments: [bound] });
  await settled(admin, id, sent.value.id);
  const kept = await conversation(admin);
  const other = (await upload(f, admin, kept, image)).value.resource_id;
  assert.equal(files(f).length, 3);

  assert.equal((await admin(`/api/management/conversations/${id}`, 'DELETE')).status, 204);
  assert.deepEqual(await rows(f, id), []);
  assert.deepEqual(files(f), [other.slice(0, 2) + '/' + other + '.enc']);
  assert.equal((await read(f, admin, bound)).status, 404);
  assert.equal((await read(f, admin, unbound)).status, 404);
  assert.equal((await read(f, admin, other)).status, 200);
  const [job] = await sql`SELECT state,resource_ids FROM management_conversation_purges WHERE conversation_id=${id}`;
  assert.equal(job.state, 'completed');
  assert.deepEqual(job.resource_ids.slice().sort(), [bound, unbound].sort());

  // An upload that is still arriving when the conversation goes: it finds nothing to belong to and leaves no file.
  let release; const gate = new Promise(resolve => { release = resolve; });
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(image.subarray(0, 16));
      gate.then(() => { try { controller.enqueue(image.subarray(16)); controller.close(); } catch { /* The connection is gone. */ } });
    },
  });
  const pending = fetch(`${h.admin}/api/management/conversations/${kept}/resources?filename=late.png`, {
    method: 'POST', headers: { 'Content-Type': 'image/png', Cookie: admin.cookie(), 'X-CSRF-Token': admin.csrf() }, body, duplex: 'half' });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await admin(`/api/management/conversations/${kept}`, 'DELETE')).status, 204);
  release();
  const late = await pending;
  assert.equal(late.status, 404);
  assert.equal((await late.json()).error, 'conversation_not_found');
  assert.deepEqual(await rows(f, kept), []);
  assert.deepEqual(files(f), []);
});

test('a purge whose sealed file cannot be removed is retried until it can', async t => {
  const f = await managementFixture(t), { h, admin } = f, store = h.store, sql = store.pg.sql;
  answerWith(f);
  const id = await conversation(admin);
  const image = png(Buffer.from('retry-fixture', 'utf8'));
  const resource = (await upload(f, admin, id, image)).value.resource_id;
  const sent = await send(admin, id, { source_message: 'with-image', content: '看图', attachments: [resource] });
  await settled(admin, id, sent.value.id);
  const path = managementResourcePath(store, resource), shard = dirname(path);
  chmodSync(shard, 0o500);
  try {
    assert.equal((await admin(`/api/management/conversations/${id}`, 'DELETE')).status, 204);
    const [job] = await sql`SELECT state,attempts,last_error FROM management_conversation_purges WHERE conversation_id=${id}`;
    assert.equal(job.state, 'retry');
    assert.equal(job.attempts, 1);
    assert.match(job.last_error, /^conversation_files_not_removed/);
    // The rows went with the first pass; the file is what the job still has to remove.
    assert.deepEqual(await rows(f, id), []);
    assert.equal(existsSync(path), true);
  } finally { chmodSync(shard, 0o700); }
  await sql`UPDATE management_conversation_purges SET next_attempt_at=now() WHERE conversation_id=${id}`;
  assert.equal(await recoverConversationPurges(store), 1);
  const [done] = await sql`SELECT state,last_error FROM management_conversation_purges WHERE conversation_id=${id}`;
  assert.equal(done.state, 'completed');
  assert.equal(done.last_error, null);
  assert.equal(existsSync(path), false);
  assert.deepEqual(files(f), []);
});

test('a turn shows its model the picture a message was sent with, through the tool and nothing else', async t => {
  const f = await managementFixture(t), { admin, modelState } = f, store = f.h.store;
  const id = await conversation(admin);
  const image = png(Buffer.from('model-input-fixture', 'utf8'));
  const resource = (await upload(f, admin, id, image, { filename: 'diagram.png' })).value.resource_id;
  const base64 = image.toString('base64');
  const seen = [];
  modelState.respond = (body, res) => {
    seen.push(body);
    const message = seen.length === 1
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call-view', type: 'function', function: { name: 'view_management_image', arguments: JSON.stringify({ resource_id: resource }) } }] }
      : { role: 'assistant', content: '图片里是一张示意图。' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  };
  const sent = await send(admin, id, { source_message: 'with-image', content: '这张图里有什么？', attachments: [resource] });
  assert.equal(sent.status, 201, JSON.stringify(sent.value));
  const done = await settled(admin, id, sent.value.id);
  assert.equal(seen.length, 2);

  // The first request tells the model what the message carries and offers the one tool that shows it.
  const context = JSON.parse(seen[0].messages[1].content);
  assert.equal(context.request, '这张图里有什么？');
  assert.deepEqual(context.attachments, [{ resource_id: resource, name: 'diagram.png', mime: 'image/png', bytes: image.length }]);
  assert.ok(seen[0].tools.some(tool => tool.function.name === 'view_management_image'));
  assert.match(seen[0].messages[0].content, /view_management_image/);
  assert.equal(JSON.stringify(seen[0]).includes(base64), false);

  // The second carries the picture itself, and nothing else of it: the tool result says where the image went.
  const observation = JSON.parse(seen[1].messages.find(message => message.role === 'tool').content);
  assert.deepEqual(observation, { resource_id: resource, name: 'diagram.png', mime: 'image/png', size: image.length, image_input: 'next_model_request' });
  const pictures = seen[1].messages.filter(message => message.role === 'user' && Array.isArray(message.content));
  assert.deepEqual(pictures, [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + base64 } }] }]);
  // What the person sees and what the turn recorded hold no bytes.
  assert.equal(done.events.find(event => event.type === 'reply').data.text, '图片里是一张示意图。');
  const events = JSON.stringify(done.events);
  assert.equal(events.includes(base64) || events.includes('data:image'), false);
  const recorded = await store.pg.sql`SELECT path FROM trajectory_files WHERE conversation_id=${id}`;
  assert.ok(recorded.length > 0);
  for (const row of recorded) {
    const text = readFileSync(join(store.trajectories.root, String(row.path)), 'utf8');
    assert.equal(text.includes(base64), false);
    assert.equal(text.includes('data:image'), false);
  }

  // A later message is told what an earlier one carried, and may still be shown it.
  const later = await send(admin, id, { source_message: 'later', content: '上一张图呢？' });
  await settled(admin, id, later.value.id);
  const followUp = JSON.parse(seen.at(-1).messages[1].content);
  assert.equal(followUp.attachments, undefined);
  assert.deepEqual(followUp.history.at(-1).attachments, [{ resource_id: resource, name: 'diagram.png', mime: 'image/png', bytes: image.length }]);

  // A model that cannot take images is told so instead of being shown one.
  const model = (await admin('/api/models/' + f.assistantModel.id)).value.model;
  assert.equal((await admin('/api/models/' + f.assistantModel.id, 'PATCH', { version: model.version, capabilities: { image_input: false } })).status, 200);
  const blind = [];
  modelState.respond = (body, res) => {
    blind.push(body);
    const message = blind.length === 1
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call-blind', type: 'function', function: { name: 'view_management_image', arguments: JSON.stringify({ resource_id: resource }) } }] }
      : { role: 'assistant', content: '当前模型看不了图片。' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  };
  const third = await send(admin, id, { source_message: 'blind', content: '再看一次这张图', attachments: [] });
  await settled(admin, id, third.value.id);
  const refused = JSON.parse(blind[1].messages.find(message => message.role === 'tool').content);
  assert.equal(refused.error, 'model_image_input_unsupported');
  assert.equal(JSON.stringify(blind).includes(base64), false);
});
