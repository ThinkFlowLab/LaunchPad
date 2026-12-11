import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { collectRepo } from './scripts/collect.mjs';
import { collectWorkflowDefs } from './scripts/workflow-catalog.mjs';
import { GitHubClient, RateLimitError } from './scripts/lib/github.mjs';
import { loadConfig } from './scripts/lib/config.mjs';

async function loadBoardConfig() {
  const file = process.env.BOT_PUBLIC_BOARD_CONFIG_FILE?.trim();
  const inline = process.env.BOT_PUBLIC_BOARD_CONFIG_JSON?.trim();
  let raw = '';
  if (file) {
    try { raw = await readFile(file, 'utf8'); } catch { raw = ''; }
  } else if (inline) {
    raw = inline;
  }
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const [full, output, state] = process.argv.slice(2), [owner, name] = full.split('/');
const reconcileRaw = process.env.BOT_PUBLIC_BOARD_RECONCILE_MS?.trim();
let fullReconcileMs;
if (reconcileRaw !== undefined && reconcileRaw !== '') {
  const parsed = /^\d+$/.test(reconcileRaw) ? Number(reconcileRaw) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0 || (parsed > 0 && parsed < 60_000)) {
    throw new Error(`BOT_PUBLIC_BOARD_RECONCILE_MS must be 0 or an integer >= 60000, got ${JSON.stringify(process.env.BOT_PUBLIC_BOARD_RECONCILE_MS)}`);
  }
  fullReconcileMs = parsed;
}
process.chdir(import.meta.dirname);
const boardConfig = await loadBoardConfig();
const writeAtomic = async (name, value) => {
  const target = path.join(output, name), tmp = `${target}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value));
  await rename(tmp, target);
};
const githubClient = new GitHubClient({
  token: process.env.GITHUB_TOKEN,
  apiBase: process.env.BOT_GITHUB_API_URL,
  // When running behind the platform's unified GitHub gateway, fail fast on 429/exhaustion
  // so PublicBoards reschedules public_board_jobs.next_attempt cleanly instead of sleeping in-process.
  ...(process.env.BOT_GITHUB_API_URL ? { maxWaitMs: 0 } : {}),
});
try {
  await collectWorkflowDefs({
    fullName: full,
    stateDir: state,
    client: githubClient,
    boardConfig,
    now: new Date(),
  });
} catch (error) {
  if (error instanceof RateLimitError) throw error;
  // Non-rate-limit catalog hiccups degrade gracefully; collect.py still collects runs & API workflows.
}
await promisify(execFile)('python3', [path.resolve('collect.py'), full, output, state],
  { timeout: 11 * 60_000, maxBuffer: 1024 * 1024 });
process.env.MONITOR_REPOS = full;
const prevDir = process.env.BOT_PUBLIC_BOARD_PREV_DIR || '';
const dirtyScopes = process.env.BOT_PUBLIC_BOARD_DIRTY_SCOPES
  ? process.env.BOT_PUBLIC_BOARD_DIRTY_SCOPES.split(',').map(s => s.trim()).filter(Boolean)
  : undefined;
const cfg = loadConfig(prevDir ? path.join(prevDir, 'public/data') : path.join(output, 'public/data'));
// Classification rules are unchanged; collect only this installation's repository with its own token.
cfg.outDir = path.join(output, 'public/data');
if (typeof boardConfig.stale_days === 'number' && Number.isSafeInteger(boardConfig.stale_days) && boardConfig.stale_days >= 1) {
  cfg.config.longOpenIssueDays = boardConfig.stale_days;
}
const configuredContributors = Array.isArray(boardConfig.internal_contributors)
  ? boardConfig.internal_contributors.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim())
  : null;
cfg.config.internalContributors = {
  [full]: configuredContributors !== null ? configuredContributors : (cfg.config.internalContributors[full] || []),
};
const summary = await collectRepo(
  { owner, name, fullName: full },
  cfg,
  githubClient,
  new Date(),
  () => {},
  {
    prevDir: prevDir ? path.join(prevDir, 'public/data') : undefined,
    stateFile: path.join(state, '.community-sync.json'),
    dirtyScopes,
    fullReconcileMs,
  },
);
await writeAtomic('summary.json', summary);
await writeAtomic('config.json', cfg.config);
// The gate page's data (#938): an older snapshot copied into this one may still have it.
await rm(path.join(output, 'gate.json'), { force: true });
