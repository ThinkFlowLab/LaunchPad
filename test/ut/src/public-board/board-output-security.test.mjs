import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALLOWED_APP_OUTPUT_EXTENSIONS,
  buildPublicBoardRedactor,
  scanPublicBoardBuffer,
  scanPublicBoardText,
  validateBoardRelativePath,
} from '../../../../dist/public-board/security-scan.js';
import {
  BoardStagingSecurityError,
  closeBoardRedactionWorkers,
  configureBoardRedactionWorkerPoolForTest,
  finalizeBoardStaging,
  getBoardRedactionWorkerPoolStatsForTest,
  runScanBoardDirectoryWorker,
  scanBoardDirectoryFailClosed,
} from '../../../../dist/public-board/redaction-worker.js';

after(async () => {
  await closeBoardRedactionWorkers();
});

test('scanPublicBoardText / scanPublicBoardBuffer / ALLOWED_APP_OUTPUT_EXTENSIONS enforce modern allowlist and fail-closed redaction', () => {
  for (const ext of ['.html', '.htm', '.css', '.js', '.mjs', '.json', '.wasm', '.avif', '.webmanifest', '.xml', '.otf', '.svg', '.woff2']) {
    assert.equal(ALLOWED_APP_OUTPUT_EXTENSIONS.has(ext), true, `expected ${ext} allowed`);
  }
  for (const blocked of ['.map', '.zip', '.tar', '.gz', '.exe', '.sh', '.py']) {
    assert.equal(ALLOWED_APP_OUTPUT_EXTENSIONS.has(blocked), false, `expected ${blocked} blocked`);
  }

  assert.deepEqual(validateBoardRelativePath('assets/app.js', { forbidHidden: true }), { ok: true, path: 'assets/app.js' });
  assert.equal(validateBoardRelativePath('.hidden.json', { forbidHidden: true }).ok, false);
  assert.equal(validateBoardRelativePath('.checkpoint.json', { forbidHidden: false }).ok, true);

  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nabcdef\n-----END OPENSSH PRIVATE KEY-----';
  assert.equal(scanPublicBoardText(pem, 'index.html')?.code, 'board_output_private_key_blocked');

  const presignedSamples = [
    'https://bucket.s3.amazonaws.com/report.html?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef1234',
    'https://obs.cn-east-3.myhuaweicloud.com/dm/report.html?AccessKeyId=HPUA123456&Expires=1800000000&Signature=abcd1234',
    'https://oss.example.com/a.json?OSSAccessKeyId=LTAI12345&Expires=1800000000&Signature=xyz',
    'https://storage.googleapis.com/b/f?X-Goog-Signature=abc123',
    'https://acct.blob.core.windows.net/c/f?sv=2024-01-01&se=2026-01-01&sp=r&sig=abcdef123',
  ];
  for (const url of presignedSamples) {
    const v = scanPublicBoardText(JSON.stringify({ url }), 'data.json');
    assert.equal(v?.code, 'board_output_presigned_url_blocked', `expected block for ${url}`);
    assert.ok(!v.reason.includes('deadbeef1234') && !v.reason.includes('HPUA123456'), 'reason must not echo secret value');
  }

  const secret = 'my_registered_obs_secret_value_123';
  const prebuilt = buildPublicBoardRedactor([secret]);
  assert.equal(scanPublicBoardBuffer(Buffer.from([0, 1, 2, ...Buffer.from(secret)]), 'img.bin', [secret], { redactor: prebuilt })?.code, 'board_output_secret_blocked');

  // NUL-prefixed binary buffers MUST still run presigned URL and high-confidence token rules.
  const nulPresigned = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]), Buffer.from('https://obs.example.com/a.png?X-Amz-Signature=deadbeef1234')]);
  assert.equal(scanPublicBoardBuffer(nulPresigned, 'chart.png')?.code, 'board_output_presigned_url_blocked');
  const nulToken = Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), Buffer.from('ghp_abcdefghijklmnopqrstuvwxyz123456')]);
  assert.equal(scanPublicBoardBuffer(nulToken, 'chart.png')?.code, 'board_output_secret_blocked');

  // Encoded forms (base64, base64url, percent-encoding) blocked fail-closed.
  const b64Secret = Buffer.from(secret, 'utf8').toString('base64');
  const b64UrlUnpadded = b64Secret.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const specialSecret = 'secret/with+chars=';
  assert.equal(scanPublicBoardBuffer(Buffer.from(`const x = "${b64Secret}";`), 'assets/app.js', [secret])?.code, 'board_output_secret_blocked');
  assert.equal(scanPublicBoardBuffer(Buffer.from(`token=${b64UrlUnpadded}`), 'leak.txt', [secret])?.code, 'board_output_secret_blocked');
  for (const variant of [encodeURIComponent(specialSecret), 'secret%2fwith%2bchars%3d', 'secret%2Fwith%2bchars%3D', '%73ecret%2fwith%2bchars%3d']) {
    assert.equal(scanPublicBoardBuffer(Buffer.from(`window.q="${variant}";`), 'assets/app.js', [specialSecret])?.code, 'board_output_secret_blocked', variant);
  }
  const preEncodedSecret = 'abcd%2FefghTAIL';
  for (const variant of ['abcd%2FefghTAIL', 'abcd%2fefghTAIL', 'abcd/efghTAIL', '%61bcd%2fefghTAIL']) {
    assert.equal(scanPublicBoardBuffer(Buffer.from(`k=${variant}`), 'assets/app.js', [preEncodedSecret])?.code, 'board_output_secret_blocked', variant);
  }

  assert.equal(scanPublicBoardText(JSON.stringify({ url: 'https://github.com/octo/hello/actions/runs/123', ok: true }), 'data.json', [secret]), null);
});

test('finalizeBoardStaging and scanBoardDirectoryFailClosed enforce fail-closed scanning, retire legacy data/ext, and isolate tainted slugs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'board-worker-sec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prevDir = join(dir, 'prev');
  const stagingDir = join(dir, 'staging');
  mkdirSync(join(prevDir, 'board/data/ext/old-legacy'), { recursive: true });
  writeFileSync(join(prevDir, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: 'octo/hello' } }));
  writeFileSync(join(prevDir, 'board/data/ext/old-legacy/tab.json'), JSON.stringify({ legacy: true }));

  mkdirSync(join(stagingDir, 'board/apps/docs'), { recursive: true });
  writeFileSync(
    join(stagingDir, 'board/apps/docs/index.html'),
    '<a href="https://obs.example.com/r.html?AccessKeyId=AK123&Signature=SIG456">report</a>',
  );

  // Direct directory scan catches presigned URLs cleanly fail-closed.
  await assert.rejects(
    () => scanBoardDirectoryFailClosed({
      mode: 'scan_directory',
      directory: join(stagingDir, 'board/apps/docs'),
      redactorValues: [],
    }),
    err => err instanceof BoardStagingSecurityError && err.code === 'board_output_presigned_url_blocked',
  );

  await assert.rejects(
    () => finalizeBoardStaging({
      stagingDir,
      prevDir,
      redactorValues: [],
      fullRedaction: false,
      failClosedPrefixes: ['board/apps/docs/'],
    }),
    err => err instanceof BoardStagingSecurityError && err.code === 'board_output_presigned_url_blocked',
  );

  // Isolate tainted slug in board/apps/ while retiring legacy board/data/ext/ from prevDir!
  const prevMixed = join(dir, 'prev-mixed');
  mkdirSync(join(prevMixed, 'board/data/ext/legacy-should-retire'), { recursive: true });
  mkdirSync(join(prevMixed, 'board/apps/bad-app'), { recursive: true });
  mkdirSync(join(prevMixed, 'board/apps/good-app'), { recursive: true });
  writeFileSync(join(prevMixed, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: 'octo/hello' } }));
  writeFileSync(join(prevMixed, 'board/data/ext/legacy-should-retire/tab.json'), '{}');
  writeFileSync(
    join(prevMixed, 'board/apps/bad-app/chart.png'),
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]), Buffer.from('k=abcd%2fefghTAIL')]),
  );
  writeFileSync(join(prevMixed, 'board/apps/bad-app/index.html'), '<h1>bad</h1>');
  writeFileSync(join(prevMixed, 'board/apps/good-app/index.html'), '<h1>good</h1>');
  const stateRoot = join(dir, 'state');
  mkdirSync(join(stateRoot, 'published-apps/bad-app'), { recursive: true });
  writeFileSync(join(stateRoot, 'published-apps/bad-app/index.html'), '<h1>bad</h1>');
  const stagingIsolated = join(dir, 'staging-isolated');
  mkdirSync(join(stagingIsolated, 'board/data'), { recursive: true });
  writeFileSync(join(stagingIsolated, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: 'octo/hello' } }));
  writeFileSync(
    join(stagingIsolated, 'board/data/manifest.json'),
    JSON.stringify({
      schema: 'launchpad.board-manifest/v1',
      extensions: [
        { slug: 'bad-app', published: true },
        { slug: 'good-app', published: true },
      ],
    }),
  );
  const isolatedRes = await finalizeBoardStaging({
    stagingDir: stagingIsolated,
    prevDir: prevMixed,
    redactorValues: ['abcd%2FefghTAIL'],
    fullRedaction: true,
    failClosedPrefixes: ['board/apps/'],
    isolateFailClosedSlugs: true,
    stateRoot,
  });
  assert.deepEqual(isolatedRes.droppedExtensionSlugs, ['bad-app']);
  assert.equal(existsSync(join(stagingIsolated, 'board/data/ext')), false, 'legacy board/data/ext must be retired');
  assert.equal(existsSync(join(stagingIsolated, 'board/apps/bad-app')), false);
  assert.equal(existsSync(join(stateRoot, 'published-apps/bad-app')), false);
  assert.equal(existsSync(join(stagingIsolated, 'board/apps/good-app/index.html')), true);
  const updatedManifest = JSON.parse(readFileSync(join(stagingIsolated, 'board/data/manifest.json'), 'utf8'));
  assert.equal(updatedManifest.extensions.find(e => e.slug === 'bad-app').published, false);
  assert.equal(updatedManifest.extensions.find(e => e.slug === 'good-app').published, true);

  // Long non-ASCII credential over-percent-encoded across the 64 KiB chunk boundary must be rejected.
  const longUnicodeSecret = 'é'.repeat(2000) + 'a';
  const straddlingPayload = 'x'.repeat(65436) + '%C3%A9'.repeat(2000) + '%61 tail';
  assert.equal(scanPublicBoardBuffer(Buffer.from(straddlingPayload, 'utf8'), 'notes.txt', [longUnicodeSecret])?.code, 'board_output_secret_blocked');

  // Legal long secrets up to 64 KiB must never crash V8 regex compilation.
  const hugeAscii = 'a'.repeat(25000) + 'Z';
  const hugeLatin = 'é'.repeat(10000) + 'a';
  assert.equal(scanPublicBoardBuffer(Buffer.from('hello world', 'utf8'), 'clean.txt', [hugeAscii, hugeLatin]), null);
  assert.equal(
    scanPublicBoardBuffer(Buffer.from(`x ${'%c3%a9'.repeat(10000)}%61 y`, 'utf8'), 'leak.txt', [hugeAscii, hugeLatin])?.code,
    'board_output_secret_blocked',
  );
});

test('redaction-worker pool reuses bounded workers, rejects queue overflow, and explicitly terminates on maxReuses/idle', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'board-worker-pool-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let i = 0; i < 6; i++) {
    writeFileSync(join(dir, `page-${i}.json`), JSON.stringify({ index: i, text: 'clean-content '.repeat(200) }));
  }

  await configureBoardRedactionWorkerPoolForTest({ maxWorkers: 1, maxQueueSize: 1, idleTtlMs: 120, maxReuses: 3 });
  t.after(async () => {
    await configureBoardRedactionWorkerPoolForTest(null);
  });

  // 1. Sequential calls reuse the single worker.
  const first = await runScanBoardDirectoryWorker({ directory: dir, redactorValues: ['secret-val-12345'] });
  const second = await runScanBoardDirectoryWorker({ directory: dir, redactorValues: ['secret-val-12345'] });
  assert.equal(first.scannedFiles, 6);
  assert.equal(second.scannedFiles, 6);
  let stats = getBoardRedactionWorkerPoolStatsForTest();
  assert.equal(stats.spawnedTotal, 1);
  assert.equal(stats.workers, 1);

  // 2. Third call reaches maxReuses=3 and terminates the worker explicitly.
  await runScanBoardDirectoryWorker({ directory: dir, redactorValues: ['secret-val-12345'] });
  stats = getBoardRedactionWorkerPoolStatsForTest();
  assert.equal(stats.workers, 0);
  assert.equal(stats.terminatedTotal, 1);

  // 3. Bursting beyond maxWorkers + maxQueueSize rejects overflow with board_worker_queue_full.
  const burst = await Promise.allSettled([
    runScanBoardDirectoryWorker({ directory: dir, redactorValues: ['secret-val-12345'] }),
    runScanBoardDirectoryWorker({ directory: dir, redactorValues: ['secret-val-12345'] }),
    runScanBoardDirectoryWorker({ directory: dir, redactorValues: ['secret-val-12345'] }),
    runScanBoardDirectoryWorker({ directory: dir, redactorValues: ['secret-val-12345'] }),
  ]);
  const overflowed = burst.filter(r => r.status === 'rejected' && r.reason?.code === 'board_worker_queue_full');
  assert.ok(overflowed.length >= 1, `expected queue overflow rejection, got: ${JSON.stringify(burst)}`);
  assert.ok(getBoardRedactionWorkerPoolStatsForTest().rejectedOverflow >= 1);

  // 4. Idle TTL automatically terminates remaining idle worker.
  await new Promise(resolve => setTimeout(resolve, 260));
  stats = getBoardRedactionWorkerPoolStatsForTest();
  assert.equal(stats.workers, 0, 'idle redaction worker must be terminated after idleTtlMs');
  assert.ok(stats.terminatedTotal >= 2);
});
