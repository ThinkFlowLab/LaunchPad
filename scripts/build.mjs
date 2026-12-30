// Build helper for npm test / npm run test:e2e and CI prebuilt dist sharing.
//
// Modes:
// - default / `--if-needed`: when BOT_USE_PREBUILT_DIST=1 and `.tmp/ci-build-manifest.json` matches the current
//   GITHUB_SHA and compiled output digests, reuses the prebuilt `dist/` and `public-board/dashboard/dist/` from the
//   single x64 `build` job instead of recompiling on every arm64 shard. Any missing file or mismatch fails closed and
//   runs a fresh build.
// - `--write-manifest`: records `.tmp/ci-build-manifest.json` after `npm run build` in CI.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MANIFEST_PATH = '.tmp/ci-build-manifest.json';
const SENTINEL_FILES = ['dist/main.js', 'public-board/dashboard/dist/index.html'];
const SHA_RE = /^[0-9a-f]{40}$/i;

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function countFiles(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += countFiles(full);
    else if (entry.isFile()) total += 1;
  }
  return total;
}

export function createBuildManifest(root = process.cwd(), sha = process.env.GITHUB_SHA || '') {
  if (!SHA_RE.test(sha)) throw new Error('GITHUB_SHA must be a 40-character hex commit SHA to write a build manifest');
  const files = {};
  for (const rel of SENTINEL_FILES) {
    const full = resolve(root, rel);
    if (!existsSync(full)) throw new Error(`missing expected build output: ${rel}`);
    files[rel] = sha256File(full);
  }
  const counts = {
    dist: countFiles(resolve(root, 'dist')),
    dashboard: countFiles(resolve(root, 'public-board/dashboard/dist')),
  };
  if (counts.dist < 1 || counts.dashboard < 1) throw new Error('build output directories are empty');
  return { version: 1, sha: sha.toLowerCase(), files, counts };
}

export function writeBuildManifest(root = process.cwd(), sha = process.env.GITHUB_SHA || '') {
  const manifest = createBuildManifest(root, sha);
  const target = resolve(root, MANIFEST_PATH);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

export function verifyPrebuiltDist(root = process.cwd(), expectedSha = process.env.GITHUB_SHA || '') {
  if (!SHA_RE.test(expectedSha)) return { ok: false, reason: 'missing or invalid GITHUB_SHA' };
  const target = resolve(root, MANIFEST_PATH);
  if (!existsSync(target)) return { ok: false, reason: 'missing build manifest' };
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(target, 'utf8'));
  } catch {
    return { ok: false, reason: 'unreadable build manifest' };
  }
  if (!manifest || manifest.version !== 1) return { ok: false, reason: 'unsupported manifest version' };
  if (typeof manifest.sha !== 'string' || manifest.sha.toLowerCase() !== expectedSha.toLowerCase()) {
    return { ok: false, reason: 'manifest SHA does not match GITHUB_SHA' };
  }
  for (const rel of SENTINEL_FILES) {
    const full = resolve(root, rel);
    if (!existsSync(full)) return { ok: false, reason: `missing ${rel}` };
    if (manifest.files?.[rel] !== sha256File(full)) return { ok: false, reason: `digest mismatch for ${rel}` };
  }
  const distCount = countFiles(resolve(root, 'dist'));
  const dashboardCount = countFiles(resolve(root, 'public-board/dashboard/dist'));
  if (manifest.counts?.dist !== distCount || manifest.counts?.dashboard !== dashboardCount) {
    return { ok: false, reason: 'file count mismatch in prebuilt dist directories' };
  }
  return { ok: true, sha: manifest.sha };
}

function runCommand(command, args, opts = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...opts });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function runFullBuild(root = process.cwd()) {
  const require = createRequire(import.meta.url);
  const tscBin = require.resolve('typescript/bin/tsc', { paths: [root] });
  runCommand(process.execPath, [tscBin, '-p', 'tsconfig.json'], { cwd: root });

  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && existsSync(npmExecPath) && /\.(?:m?js|cjs)$/i.test(npmExecPath)) {
    runCommand(process.execPath, [npmExecPath, 'run', 'build', '--workspace=bot-public-dashboard'], { cwd: root });
  } else {
    runCommand(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build', '--workspace=bot-public-dashboard'], {
      cwd: root,
      shell: process.platform === 'win32',
    });
  }
}

function main() {
  const mode = process.argv[2] || '--if-needed';
  if (mode === '--write-manifest') {
    const manifest = writeBuildManifest();
    console.log(`Recorded CI build manifest for ${manifest.sha.slice(0, 12)} (${manifest.counts.dist} dist, ${manifest.counts.dashboard} dashboard files)`);
    return;
  }
  if (mode !== '--if-needed') {
    console.error('usage: node scripts/build.mjs [--if-needed | --write-manifest]');
    process.exit(2);
  }
  if (process.env.BOT_USE_PREBUILT_DIST === '1') {
    const check = verifyPrebuiltDist();
    if (check.ok) {
      console.log(`Using verified prebuilt dist for ${check.sha.slice(0, 12)}`);
      return;
    }
    console.log(`Prebuilt dist unavailable (${check.reason}); cleaning partial output and running full build`);
    rmSync(resolve(process.cwd(), 'dist'), { recursive: true, force: true });
    rmSync(resolve(process.cwd(), 'public-board/dashboard/dist'), { recursive: true, force: true });
  }
  runFullBuild();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
