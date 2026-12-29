import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { request } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { auditAll } from '../../../fixtures/identity-copies.mjs';
import { Redactor, sha } from '../../../../dist/agent/common.js';
import { fetchGitHubMedia } from '../../../../dist/github/fetch-media.js';
import { registerHostedMedia } from '../../../../dist/github/hosted-pr-media.js';
import { AGENT_MEDIA_UPLOAD_LIMITS } from '../../../../dist/agent-api/media.js';

const execFileAsync = promisify(execFile);
const ORIGIN = 'https://media.example.test';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAZkAAAAASUVORK5CYII=', 'base64');
const jpg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from('1a000000', 'hex'), Buffer.from('WEBP'), Buffer.from('VP8L', 'latin1'), Buffer.from('0d000000', 'hex'), Buffer.alloc(12)]);
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const html = Buffer.from('<html><body>not an image</body></html>');
const mp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');

async function agentFetch(base, path, token, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      Connection: 'close',
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-json response */ }
  return { status: res.status, headers: res.headers, text, json };
}

async function uploadRaw(base, project, token, bytes, { contentType = 'image/png', method = 'POST' } = {}) {
  const res = await fetch(`${base}/api/agent/v1/projects/${encodeURIComponent(project)}/media`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': contentType,
      Connection: 'close',
    },
    ...(bytes !== undefined ? { body: bytes } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-json response */ }
  return { status: res.status, headers: res.headers, text, json };
}

function rawRequest(origin, path, method = 'GET') {
  return new Promise((resolveRequest, reject) => {
    const target = new URL(origin);
    const req = request({ host: target.hostname, port: target.port, path, method }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolveRequest({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

function mediaPath(url) {
  return new URL(url).pathname;
}

async function createToken(client, body) {
  const result = await client('/api/identity/tokens', 'POST', { name: 'Media upload', scopes: ['tasks'], expires_in_days: 7, ...body });
  assert.equal(result.status, 201, JSON.stringify(result.value));
  return result.value;
}

test('media_upload REST accepts PNG/JPEG/GIF/WebP by magic bytes, ignores Content-Type, and rejects invalid, oversized and secret-bearing files', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  const repo = await repository(admin, acc.id, '101');
  await h.store.settings.set('onboarding.public', { origin: ORIGIN });
  const { token } = await createToken(admin, { project_ids: [repo.id] });
  // The largest image must fit the control plane's request time limit even through a slow tunnel (64 KiB/s here).
  assert.ok(h.server.requestTimeout >= AGENT_MEDIA_UPLOAD_LIMITS.max_bytes / (64 * 1024) * 1000);
  assert.equal(h.server.headersTimeout, 10_000);

  const formats = [
    ['png', png, 'image/png'],
    ['jpg', jpg, 'image/jpeg'],
    ['gif', gif, 'image/gif'],
    ['webp', webp, 'image/webp'],
  ];
  const issued = [];
  for (const [format, bytes, mime] of formats) {
    // Deliberately wrong Content-Type: format must be detected from file bytes only.
    const res = await uploadRaw(h.admin, repo.full_name, token, bytes, { contentType: 'text/plain' });
    assert.equal(res.status, 201, `${format}: ${res.text}`);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.tool, 'media_upload');
    const result = res.json.result;
    assert.equal(result.format, format);
    assert.equal(result.bytes, bytes.length);
    assert.match(result.url, new RegExp(`^${ORIGIN.replaceAll('.', '\\.')}/pr-media/[a-f0-9]{64}$`));
    assert.equal(result.markdown, `![image](${result.url})`);
    const served = await rawRequest(h.admin, mediaPath(result.url));
    assert.equal(served.status, 200);
    assert.equal(served.headers['content-type'], mime);
    assert.equal(served.headers['cache-control'], 'private, no-store');
    assert.equal(served.headers['referrer-policy'], 'no-referrer');
    assert.equal(served.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(served.bytes, bytes);
    issued.push({ ...result, bytes });
  }

  // Every upload returns a fresh random link, while identical bytes share one content-addressed blob.
  const duplicate = await uploadRaw(h.admin, repo.id, token, png, { contentType: 'application/octet-stream' });
  assert.equal(duplicate.status, 201);
  assert.notEqual(duplicate.json.result.url, issued[0].url);
  const duplicateServed = await rawRequest(h.admin, mediaPath(duplicate.json.result.url));
  assert.deepEqual(duplicateServed.bytes, png);
  const blobCount = await h.store.pg.sql`SELECT count(*)::int AS n FROM trajectory_blobs WHERE repository_id=${repo.id}`;
  assert.equal(blobCount[0].n, 4, 'duplicate uploads reuse the stored blob');

  // Rejections: non-image formats, SVG/HTML/video spoofing an image Content-Type, empty body.
  for (const [label, bytes] of [['svg', svg], ['html', html], ['video', mp4], ['empty', Buffer.alloc(0)]]) {
    const before = (await h.store.pg.sql`SELECT count(*)::int AS n FROM hosted_pr_media`)[0].n;
    const res = await uploadRaw(h.admin, repo.full_name, token, bytes, { contentType: 'image/png' });
    assert.equal(res.status, 400, label);
    assert.equal(res.json.error, 'media_upload_invalid_format');
    const after = (await h.store.pg.sql`SELECT count(*)::int AS n FROM hosted_pr_media`)[0].n;
    assert.equal(after, before, `${label} must not leave a readable link`);
  }

  // Credentials already registered in the control plane are rejected and no link is stored.
  const secretPng = Buffer.concat([png, Buffer.from(`\n${acc.token}`)]);
  const beforeSecret = (await h.store.pg.sql`SELECT count(*)::int AS n FROM hosted_pr_media`)[0].n;
  const secretRes = await uploadRaw(h.admin, repo.full_name, token, secretPng, { contentType: 'image/png' });
  assert.equal(secretRes.status, 400);
  assert.equal(secretRes.json.error, 'media_upload_credential_detected');
  assert.equal((await h.store.pg.sql`SELECT count(*)::int AS n FROM hosted_pr_media`)[0].n, beforeSecret);

  // Size boundary: exactly 5 MiB succeeds; one byte more fails with 413.
  const exact = Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024 - png.length)]);
  const exactRes = await uploadRaw(h.admin, repo.full_name, token, exact, { contentType: 'image/png' });
  assert.equal(exactRes.status, 201, exactRes.text.slice(0, 300));
  assert.equal(exactRes.json.result.bytes, exact.length);
  const tooBig = Buffer.concat([exact, Buffer.from([0])]);
  const bigRes = await uploadRaw(h.admin, repo.full_name, token, tooBig, { contentType: 'image/png' });
  assert.equal(bigRes.status, 413);
  assert.equal(bigRes.json.error, 'payload_too_large');

  const getRes = await uploadRaw(h.admin, repo.full_name, token, undefined, { method: 'GET' });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.json.error, 'method_not_allowed');

  const audit = await auditAll(h.store, "SELECT * FROM audit WHERE action='agent_media.upload'");
  assert.ok(audit.length >= 5);
  const adminId = (await agentFetch(h.admin, '/api/agent/v1/whoami', token)).json.user.id;
  for (const row of audit) {
    assert.equal(row.user_id, adminId);
    assert.equal(row.repository_id, repo.id);
  }
  for (const item of issued) {
    assert.ok(!JSON.stringify(audit).includes(new URL(item.url).pathname));
  }
});

test('media_upload enforces auth/scope/project/capability/installation/origin, supports MCP/tool/CLI parity, and keeps uploaded images readable after token revocation or project deletion', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  const repoA = await repository(admin, acc.id, '101');
  const repoB = await repository(admin, acc.id, '102');
  await h.store.settings.set('onboarding.public', { origin: ORIGIN });

  const bootstrap = await agentFetch(h.admin, '/docs/agent-bootstrap.md', null);
  assert.equal(bootstrap.status, 200);
  assert.match(bootstrap.text, /media_upload/);
  assert.match(bootstrap.text, /reverse proxy/i);

  const tasksA = await createToken(admin, { project_ids: [repoA.id] });
  const tasksAll = await createToken(admin, {});
  const readA = await createToken(admin, { scopes: ['read'], project_ids: [repoA.id] });
  const tasksB = await createToken(admin, { project_ids: [repoB.id] });

  // Missing/read-only token and wrong pinned project are refused before body validation.
  const missing = await uploadRaw(h.admin, repoA.full_name, null, Buffer.from('not-an-image'));
  assert.equal(missing.status, 401);
  assert.equal(missing.json.error, 'agent_token_required');
  const readOnly = await uploadRaw(h.admin, repoA.full_name, readA.token, Buffer.from('not-an-image'));
  assert.equal(readOnly.status, 403);
  assert.equal(readOnly.json.error, 'token_scope_forbidden');
  assert.equal(readOnly.json.detail.required_scope, 'tasks');
  const wrongProject = await uploadRaw(h.admin, repoA.full_name, tasksB.token, Buffer.from('not-an-image'));
  assert.equal(wrongProject.status, 403);
  assert.equal(wrongProject.json.error, 'token_project_forbidden');

  // A user with only read/triage access to the repository lacks tasks.write even with a tasks-scoped token.
  const readerPass = testPassword();
  const createdReader = await admin('/api/users', 'POST', { username: 'media-reader', password: readerPass, repository_ids: [repoA.id] });
  assert.equal(createdReader.status, 201);
  await seed(h.store, "UPDATE scoped_grants SET capabilities=? WHERE principal_id=?", JSON.stringify(['tasks.read']), createdReader.value.user.id);
  await h.store.directory.refresh(['scoped_grants']);
  const readerClient = h.client();
  assert.equal((await readerClient('/api/auth/login', 'POST', { username: 'media-reader', password: readerPass })).status, 200);
  const readerToken = await createToken(readerClient, { project_ids: [repoA.id] });
  const capabilityDenied = await uploadRaw(h.admin, repoA.full_name, readerToken.token, Buffer.from('not-an-image'));
  assert.equal(capabilityDenied.status, 403);
  assert.equal(capabilityDenied.json.error, 'capability_forbidden');

  // Public HTTPS origin is required.
  await h.store.settings.set('onboarding.public', { origin: 'http://127.0.0.1' });
  const noOrigin = await uploadRaw(h.admin, repoA.full_name, tasksA.token, png);
  assert.equal(noOrigin.status, 409);
  assert.equal(noOrigin.json.error, 'media_upload_origin_missing');
  await h.store.settings.set('onboarding.public', { origin: ORIGIN });

  // A disabled/suspended installation refuses uploads; an active installation allows them.
  await seed(h.store, "UPDATE accounts SET type='github_app', app_id='123' WHERE id=?", acc.id);
  await seed(h.store, `INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,status,scope_pending,updated_at)
    VALUES('github.com/123/55','github.com','123','55',?,'10','Organization','fixture','suspended',0,?)`, acc.id, new Date().toISOString());
  await seed(h.store, `INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present)
    VALUES('github.com/123/55',?,?, '10','fixture',false,true)`, repoA.id, repoA.full_name);
  const disabledInstall = await uploadRaw(h.admin, repoA.full_name, tasksA.token, png);
  assert.equal(disabledInstall.status, 403);
  assert.equal(disabledInstall.json.error, 'media_upload_installation_unavailable');
  await seed(h.store, "UPDATE github_installations SET status='active', scope_pending=0 WHERE ref='github.com/123/55'");
  await seed(h.store, "UPDATE installation_repositories SET present=1 WHERE installation_ref='github.com/123/55'");
  const activePng = await uploadRaw(h.admin, repoA.full_name, tasksA.token, png);
  assert.equal(activePng.status, 201);
  const activeResult = activePng.json.result;
  const [row] = await h.store.pg.sql`SELECT * FROM hosted_pr_media WHERE token_hash=${await tokenHashFor(h.store, repoA.id, 'png')}`;
  assert.ok(row);
  assert.equal(row.uploader_user_id, (await agentFetch(h.admin, '/api/agent/v1/whoami', tasksA.token)).json.user.id);
  assert.equal(row.uploader_token_id, tasksA.record.id);
  assert.ok(row.uploaded_at);

  // Unified tool and MCP accept project + content_base64 (including a >750 KiB image whose base64 exceeds the default 1 MiB limit).
  const largePng = Buffer.concat([png, Buffer.alloc(800 * 1024 - png.length)]);
  const toolLarge = await agentFetch(h.admin, '/api/agent/v1/tools/media_upload', tasksA.token, {
    method: 'POST',
    body: { project: repoA.id, content_base64: largePng.toString('base64') },
  });
  assert.equal(toolLarge.status, 200, toolLarge.text.slice(0, 300));
  assert.equal(toolLarge.json.tool, 'media_upload');
  assert.equal(toolLarge.json.result.format, 'png');
  assert.equal(toolLarge.json.result.bytes, largePng.length);

  const smallPng = Buffer.from(png);
  const toolSmall = await agentFetch(h.admin, '/api/agent/v1/tools/media_upload', tasksA.token, {
    method: 'POST',
    body: { project: repoA.full_name, content_base64: smallPng.toString('base64') },
  });
  assert.equal(toolSmall.status, 200);
  assert.deepEqual(Object.keys(toolSmall.json.result).sort(), ['bytes', 'format', 'markdown', 'url']);
  assert.equal(toolSmall.json.result.bytes, smallPng.length);

  const mcp = await agentFetch(h.admin, '/api/agent/v1/mcp', tasksA.token, {
    method: 'POST',
    body: {
      jsonrpc: '2.0', id: 11, method: 'tools/call',
      params: { name: 'media_upload', arguments: { project: repoA.full_name, content_base64: smallPng.toString('base64') } },
    },
  });
  assert.equal(mcp.status, 200);
  assert.equal(mcp.json.result.isError, false);
  const mcpResult = mcp.json.result.structuredContent;
  assert.equal(mcpResult.format, 'png');
  assert.equal(mcpResult.bytes, smallPng.length);
  assert.match(mcpResult.markdown, /^!\[image\]\(https:\/\/media\.example\.test\/pr-media\/[a-f0-9]{64}\)$/);
  assert.notEqual(mcpResult.url, toolSmall.json.result.url);

  const invalidBase64 = await agentFetch(h.admin, '/api/agent/v1/tools/media_upload', tasksA.token, {
    method: 'POST', body: { project: repoA.id, content_base64: 'not base64!!' },
  });
  assert.equal(invalidBase64.status, 400);
  assert.equal(invalidBase64.json.error, 'media_upload_invalid_base64');
  const tooBigBase64 = await agentFetch(h.admin, '/api/agent/v1/tools/media_upload', tasksA.token, {
    method: 'POST', body: { project: repoA.id, content_base64: Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024 - png.length + 1)]).toString('base64') },
  });
  assert.equal(tooBigBase64.status, 413);
  assert.equal(tooBigBase64.json.error, 'payload_too_large');

  // CLI prints paste-ready Markdown.
  const cliDir = mkdtempSync(join(tmpdir(), 'media-cli-'));
  t.after(() => rmSync(cliDir, { recursive: true, force: true }));
  const cliFile = join(cliDir, 'shot.png');
  writeFileSync(cliFile, png);
  const cliPath = resolve('agent-skill/launchpad/scripts/launchpad.py');
  const { stdout } = await execFileAsync('python3', ['-B', cliPath, 'media-upload', repoA.full_name, cliFile], {
    env: { ...process.env, LAUNCHPAD_URL: h.admin, LAUNCHPAD_TOKEN: tasksA.token },
    encoding: 'utf8',
  });
  const markdown = stdout.trim();
  assert.match(markdown, /^!\[image\]\(https:\/\/media\.example\.test\/pr-media\/[a-f0-9]{64}\)$/);
  const cliUrl = /\((https:\/\/[^)]+)\)/.exec(markdown)[1];
  assert.deepEqual((await rawRequest(h.admin, mediaPath(cliUrl))).bytes, png);

  // Same-repository fetch_github_media maps the user-uploaded hosted token locally with zero outbound network.
  const writes = new Map();
  const mediaFetch = await fetchGitHubMedia({
    store: h.store,
    repository: { id: repoA.id, full_name: repoA.full_name },
    redactor: new Redactor(),
    guard: async () => {},
    scopes: ['issues'],
    writer: {
      async writeChunk(targetPath, data, offset, final) {
        const current = writes.get(targetPath) ?? Buffer.alloc(0);
        assert.equal(offset, current.length);
        writes.set(targetPath, Buffer.concat([current, data]));
        return { ok: true, final };
      },
      fetchImpl: async () => { throw new Error('hosted local media must not call outbound network'); },
      lookup: async () => { throw new Error('hosted local media must not perform DNS lookup'); },
    },
    getApiClient: async () => { throw new Error('hosted local media must not request a GitHub client'); },
  }, { url: activeResult.url });
  assert.equal(mediaFetch.source, 'hosted_local');
  assert.equal(mediaFetch.format, 'png');
  assert.equal(mediaFetch.mime, 'image/png');
  assert.equal(mediaFetch.size_bytes, png.length);
  assert.deepEqual([...writes.values()][0], png);
  const crossRepo = await fetchGitHubMedia({
    store: h.store,
    repository: { id: repoB.id, full_name: repoB.full_name },
    redactor: new Redactor(),
    guard: async () => {},
    scopes: ['issues'],
    writer: {
      async writeChunk() { return { ok: true }; },
      fetchImpl: async () => { throw new Error('unexpected network'); },
      lookup: async () => { throw new Error('unexpected DNS'); },
    },
    getApiClient: async () => { throw new Error('unexpected client'); },
  }, { url: activeResult.url });
  assert.equal(crossRepo.error, 'hosted_media_not_found');

  // Revoking the upload token keeps issued images readable, but blocks new uploads.
  assert.equal((await admin(`/api/identity/tokens/${tasksA.record.id}`, 'DELETE', {})).status, 200);
  assert.deepEqual((await rawRequest(h.admin, mediaPath(activeResult.url))).bytes, png);
  const revokedUpload = await uploadRaw(h.admin, repoA.full_name, tasksA.token, png);
  assert.equal(revokedUpload.status, 401);
  assert.equal(revokedUpload.json.error, 'invalid_agent_token');

  // No listing endpoint and malformed /pr-media paths stay 404.
  const tokenPath = mediaPath(activeResult.url);
  for (const bad of ['/pr-media', '/pr-media/', `/pr-media/${sha(png)}`, `${tokenPath}/`, `${tokenPath}?download=1`,
    `/pr-media/../${tokenPath.slice(1)}`, `/pr-media/%2e%2e${tokenPath}`, `/pr-media/%2f${tokenPath.slice('/pr-media/'.length)}`]) {
    assert.equal((await rawRequest(h.admin, bad)).status, 404, bad);
  }
  assert.equal((await rawRequest(h.admin, tokenPath, 'POST')).status, 404);
  assert.equal((await agentFetch(h.admin, '/api/agent/v1/media', tasksAll.token)).status, 404);

  // Project deletion invalidates its uploaded links.
  const otherUpload = await uploadRaw(h.admin, repoB.full_name, tasksB.token, webp);
  assert.equal(otherUpload.status, 201);
  assert.equal((await rawRequest(h.admin, mediaPath(otherUpload.json.result.url))).status, 200);
  await seed(h.store, 'DELETE FROM repositories WHERE id=?', repoB.id);
  assert.equal((await rawRequest(h.admin, mediaPath(otherUpload.json.result.url))).status, 404);
  assert.equal((await h.store.pg.sql`SELECT count(*)::int AS n FROM hosted_pr_media WHERE repository_id=${repoB.id}`)[0].n, 0);
});

async function tokenHashFor(store, repositoryId, format) {
  const rows = await store.pg.sql`SELECT token_hash FROM hosted_pr_media WHERE repository_id=${repositoryId} AND format=${format} ORDER BY uploaded_at DESC LIMIT 1`;
  return rows[0]?.token_hash;
}

test('media_upload enforces per-person rolling quotas across tokens and projects without affecting other users or bot media', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  const repoA = await repository(admin, acc.id, '101');
  const repoB = await repository(admin, acc.id, '102');
  await h.store.settings.set('onboarding.public', { origin: ORIGIN });

  const tokenA = await createToken(admin, { project_ids: [repoA.id] });
  const tokenB = await createToken(admin, { project_ids: [repoB.id] });
  const adminId = (await agentFetch(h.admin, '/api/agent/v1/whoami', tokenA.token)).json.user.id;

  const otherPass = testPassword();
  const createdOther = await admin('/api/users', 'POST', { username: 'media-other', password: otherPass, repository_ids: [repoA.id] });
  assert.equal(createdOther.status, 201);
  const otherClient = h.client();
  assert.equal((await otherClient('/api/auth/login', 'POST', { username: 'media-other', password: otherPass })).status, 200);
  const otherToken = await createToken(otherClient, { project_ids: [repoA.id] });

  const first = await uploadRaw(h.admin, repoA.full_name, tokenA.token, png);
  assert.equal(first.status, 201, first.text);
  const stored = await h.store.pg.sql`SELECT uploader_user_id, uploader_token_id, uploaded_at, bytes, format FROM hosted_pr_media WHERE token_hash=${await tokenHashFor(h.store, repoA.id, 'png')}`;
  assert.equal(stored[0].uploader_user_id, adminId);
  assert.equal(stored[0].uploader_token_id, tokenA.record.id);
  assert.ok(stored[0].uploaded_at);
  assert.equal(stored[0].bytes, png.length);
  assert.equal(stored[0].format, 'png');

  // Fill the 1-hour window to 180 images (1 real upload + 179 past uploads by the same person).
  await h.store.pg.sql`INSERT INTO hosted_pr_media
    (token_hash, repository_id, blob_hash, format, bytes, uploader_user_id, uploader_token_id, uploaded_at)
    SELECT lpad(to_hex(g), 64, '0'), ${repoA.id}, ${'a'.repeat(64)}, 'png', 1, ${adminId}, ${tokenA.record.id}, now()
    FROM generate_series(1, 179) g`;
  const hourly = await uploadRaw(h.admin, repoA.full_name, tokenA.token, png);
  assert.equal(hourly.status, 429);
  assert.equal(hourly.json.error, 'media_upload_hourly_limit');
  assert.equal(hourly.json.detail.window, '1h');
  assert.equal(hourly.json.detail.limit_images, 180);
  assert.ok(!hourly.text.includes('/pr-media/'));
  // A second token of the same person on another project shares the quota, and the quota check precedes body validation.
  const crossToken = await uploadRaw(h.admin, repoB.full_name, tokenB.token, Buffer.from('not-an-image'));
  assert.equal(crossToken.status, 429);
  assert.equal(crossToken.json.error, 'media_upload_hourly_limit');

  // Another person is unaffected.
  const otherUpload = await uploadRaw(h.admin, repoA.full_name, otherToken.token, png);
  assert.equal(otherUpload.status, 201);

  // Rolling window recovers automatically once the earlier uploads age past one hour.
  await h.store.pg.sql`UPDATE hosted_pr_media SET uploaded_at = now() - interval '2 hours' WHERE uploader_user_id=${adminId}`;
  const recovered = await uploadRaw(h.admin, repoA.full_name, tokenA.token, png);
  assert.equal(recovered.status, 201, recovered.text);

  // Daily byte quota (1 GiB in the last 24h) uses a distinct 429 code and also applies across tokens/projects.
  await h.store.pg.sql`INSERT INTO hosted_pr_media
    (token_hash, repository_id, blob_hash, format, bytes, uploader_user_id, uploader_token_id, uploaded_at)
    VALUES (${'f'.repeat(64)}, ${repoA.id}, ${'b'.repeat(64)}, 'png', ${1024 * 1024 * 1024}, ${adminId}, ${tokenA.record.id}, now() - interval '2 hours')`;
  const daily = await uploadRaw(h.admin, repoA.full_name, tokenA.token, png);
  assert.equal(daily.status, 429);
  assert.equal(daily.json.error, 'media_upload_daily_limit');
  assert.equal(daily.json.detail.window, '24h');
  assert.equal(daily.json.detail.limit_bytes, 1024 * 1024 * 1024);
  const dailyCross = await uploadRaw(h.admin, repoB.full_name, tokenB.token, png);
  assert.equal(dailyCross.status, 429);
  assert.equal(dailyCross.json.error, 'media_upload_daily_limit');

  // Bot-published media has no uploader columns, does not consume quota, and still works while the person is limited.
  const botBlob = await h.store.trajectories.putBlob(png.toString('base64'), repoA.id);
  const botToken = await registerHostedMedia(h.store, repoA.id, botBlob.$blob, 'png', png.length);
  const botServed = await rawRequest(h.admin, `/pr-media/${botToken}`);
  assert.equal(botServed.status, 200);
  assert.deepEqual(botServed.bytes, png);
  const botMeta = await h.store.pg.sql`SELECT uploader_user_id, uploader_token_id, uploaded_at FROM hosted_pr_media WHERE uploader_user_id IS NULL`;
  assert.equal(botMeta.length, 1);
  assert.equal(botMeta[0].uploader_user_id, null);
  assert.equal(botMeta[0].uploader_token_id, null);
  assert.equal(botMeta[0].uploaded_at, null);

  // Rolling 24-hour window recovers once the old bytes age out.
  await h.store.pg.sql`UPDATE hosted_pr_media SET uploaded_at = now() - interval '25 hours' WHERE uploader_user_id=${adminId}`;
  const dailyRecovered = await uploadRaw(h.admin, repoA.full_name, tokenA.token, png);
  assert.equal(dailyRecovered.status, 201, dailyRecovered.text);

  // Audit records only uploader and project, never links or random tokens.
  const otherId = (await agentFetch(h.admin, '/api/agent/v1/whoami', otherToken.token)).json.user.id;
  const audit = await auditAll(h.store, "SELECT * FROM audit WHERE action='agent_media.upload'");
  assert.ok(audit.length >= 4);
  assert.deepEqual(new Set(audit.map(row => row.user_id)), new Set([adminId, otherId]));
  for (const row of audit) assert.equal(row.repository_id, repoA.id);
  const serialized = JSON.stringify(audit);
  for (const url of [first.json.result.url, recovered.json.result.url, dailyRecovered.json.result.url, otherUpload.json.result.url]) {
    assert.ok(!serialized.includes(new URL(url).pathname));
    assert.ok(!serialized.includes(url));
  }
  for (const secret of [tokenA.token, tokenB.token, otherToken.token]) assert.ok(!serialized.includes(secret));
});
