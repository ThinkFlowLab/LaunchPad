import { mkdirSync, mkdtempSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

// Disable GitHub API wall-clock pacing sleeps in loopback E2E workers unless explicitly overridden.
process.env.BOT_GITHUB_PACING_DISABLED ??= '1';

// Isolate E2E temporary files (SQLite harnesses, Chromium profiles, fixture dirs) under worktree .tmp/e2e-tmp/
// instead of host /tmp (tmpfs), and clean up the run directory in globalTeardown once all workers finish.
if (!process.env.BOT_E2E_TMPDIR) {
  const e2eTmpBase = resolve('.tmp/e2e-tmp');
  mkdirSync(e2eTmpBase, { recursive: true });
  const runTmp = mkdtempSync(join(e2eTmpBase, 'run-'));
  process.env.BOT_E2E_TMPDIR = runTmp;
  process.env.BOT_E2E_TMPDIR_OWNED = '1';
  process.env.TMPDIR = runTmp;
  delete process.env.TMP;
  delete process.env.TEMP;
}

const DEFAULT_MAX_WORKERS = 4;
const defaultWorkers = Math.min(availableParallelism(), DEFAULT_MAX_WORKERS);
const envWorkers = process.env.BOT_E2E_WORKERS !== undefined && process.env.BOT_E2E_WORKERS !== ''
  ? Number(process.env.BOT_E2E_WORKERS)
  : defaultWorkers;
const workers = Number.isInteger(envWorkers) && envWorkers >= 1 ? envWorkers : defaultWorkers;

const reporters = [['list']];
if (process.env.PLAYWRIGHT_JUNIT) reporters.push(['junit', { outputFile: resolve(process.env.PLAYWRIGHT_JUNIT) }]);
const part = process.env.BOT_E2E_SHARD;
if (part && !['1/1', '1/2', '2/2'].includes(part)) throw new Error('Invalid BOT_E2E_SHARD');
const shard = part && part !== '1/1' ? { current: Number(part[0]), total: 2 } : null;
if (shard) reporters.push([fileURLToPath(new URL('../framework/e2e-shards.mjs', import.meta.url))]);

// A spec file is one test set: its tests stay in order, while independent files share the local worker pool.
export default defineConfig({
  testDir: '.',
  workers,
  fullyParallel: false,
  shard,
  timeout: 30000,
  outputDir: resolve('.tmp/e2e-results'),
  // The run's PostgreSQL server, shared by the workers; its teardown removes the server.
  globalSetup: fileURLToPath(new URL('./global-setup.mjs', import.meta.url)),
  globalTeardown: fileURLToPath(new URL('./global-teardown.mjs', import.meta.url)),
  // PLAYWRIGHT_JUNIT: a JUnit report as well, which Nightly uploads for the public board's scheduled-run charts (#938).
  reporter: reporters,
  use: { browserName: 'chromium', headless: true, locale: 'zh-CN' },
});
