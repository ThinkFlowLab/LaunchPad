import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { jsonBodyLimit, readBody, readJsonInput } from '../../../../dist/app/request-body.js';

const MiB = 1024 * 1024;

function request(bytes, headers = { 'content-type': 'application/json; charset=utf-8' }) {
  return Object.assign(Readable.from([bytes]), { headers });
}

test('body reader drains oversized streams and preserves the exact byte prefix', async () => {
  const bytes = Buffer.from('a中b');
  const chunks = [bytes.subarray(0, 1), bytes.subarray(1, 4), bytes.subarray(4)];
  const stream = Readable.from(chunks);
  assert.deepEqual(await readBody(stream, 2), { bytes: bytes.subarray(0, 2), complete: false });
  assert.ok(stream.readableEnded);
  assert.deepEqual(await readBody(Readable.from(chunks), bytes.length), { bytes, complete: true });
});

test('JSON byte limits depend on both the method and the complete route', () => {
  const repo = '/api/repositories/123';
  for (const [method, path, limit] of [
    ['POST', repo + '/knowledge-files', Infinity], ['PUT', repo + '/knowledge-files/k', Infinity],
    ['PUT', repo + '/notes/n', Infinity], ['PUT', repo + '/manager', Infinity],
    ['PUT', repo + '/board/data', 16 * MiB], ['PUT', repo + '/board/scripts', 12 * MiB],
    ['POST', repo + '/board/extensions', 12 * MiB], ['PUT', repo + '/board/extensions/x', 12 * MiB],
    ['POST', repo + '/board/extensions/x/runs', 12 * MiB], ['POST', '/api/management/commands', 12 * MiB],
    ['POST', repo + '/skills', 12 * MiB], ['PUT', repo + '/skills/s', 12 * MiB],
    ['POST', '/api/me/skills', 12 * MiB], ['PUT', '/api/me/skills/s', 12 * MiB],
    ['POST', repo + '/secrets', 8 * MiB], ['DELETE', repo + '/secrets/a/b', 8 * MiB],
    ['POST', repo + '/manager', MiB], ['POST', repo + '/board/data', MiB],
    ['PUT', '/api/me/skills', MiB], ['PUT', '/api/me/skills/s/extra', MiB],
    ['PUT', repo + '/secrets-extra', MiB], ['DELETE', repo + '/knowledge-files/k', MiB],
  ]) assert.equal(jsonBodyLimit(method, path), limit, method + ' ' + path);
});

test('JSON parsing rejects unsupported media before reading and preserves distinct input errors', async () => {
  const path = '/api/setup';
  const plain = request('{}', { 'content-type': 'text/plain' });
  await assert.rejects(readJsonInput(plain, 'POST', path), { status: 415, code: 'json_required' });
  assert.equal(plain.readableDidRead, false);
  await assert.rejects(readJsonInput(request('{'), 'POST', path), { status: 400, code: 'invalid_json' });
  await assert.rejects(readJsonInput(request('[]'), 'POST', path), { status: 400, code: 'expected_object' });
  await assert.rejects(readJsonInput(request(Buffer.alloc(MiB + 1)), 'POST', path), { status: 413, code: 'payload_too_large' });
});

test('profile deletion allows an empty body but still enforces the byte limit on JSON', async () => {
  const path = '/api/me/profile';
  assert.deepEqual(await readJsonInput(request('', {}), 'DELETE', path), {});
  await assert.rejects(readJsonInput(request('', {}), 'DELETE', '/api/me/skills/s'), { status: 415, code: 'json_required' });
  await assert.rejects(readJsonInput(request(''), 'PUT', path), { status: 400, code: 'invalid_json' });
  const value = { name: '中文' };
  const json = JSON.stringify(value);
  const full = json + ' '.repeat(16 * 1024 - Buffer.byteLength(json));
  assert.deepEqual(await readJsonInput(request(full), 'PUT', path), value);
  await assert.rejects(readJsonInput(request(full + ' '), 'DELETE', path), { status: 413, code: 'profile_payload_too_large' });
});
