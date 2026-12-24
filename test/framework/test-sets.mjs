// Runs the unit tests as test sets: the files of one set run one after another in a node --test process of their own,
// and different sets run at the same time. Each set gets its own TMPDIR and HOME inside one run directory under .tmp/,
// and its processes may only connect to loopback (test/framework/test-network-guard.mjs). Rules for writing tests that fit
// this: CONTRIBUTING.md, section 检查与测试.
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverSets, planShards } from './test-plan.mjs';
import { testRunDatabase } from './postgres.mjs';

const usage = 'usage: node test/framework/test-sets.mjs [--jobs N] [--shard INDEX/TOTAL] [test/.../<name>.test.mjs ...]';
const DEFAULT_MAX_JOBS = 12;
const UT_BATCH_SIZE = 16;
const isWindows = process.platform === 'win32';
const hasProc = existsSync('/proc');
const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
const defaultJobs = Math.min(availableParallelism(), DEFAULT_MAX_JOBS);
let jobs = process.env.BOT_TEST_JOBS !== undefined && process.env.BOT_TEST_JOBS !== '' ? Number(process.env.BOT_TEST_JOBS) : defaultJobs, shardArg = process.env.BOT_TEST_SHARD;
const picked = [];
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === '--jobs') jobs = Number(process.argv[++i]);
  else if (arg.startsWith('--jobs=')) jobs = Number(arg.slice('--jobs='.length));
  else if (arg === '--shard') shardArg = process.argv[++i] ?? '';
  else if (arg.startsWith('--shard=')) shardArg = arg.slice('--shard='.length);
  else if (arg.startsWith('-')) fail(usage);
  else picked.push(arg);
}
if (!Number.isInteger(jobs) || jobs < 1) fail(usage);
// #1371: the wall-clock limit of one set, in seconds. node --test waits forever for a test without a timeout of its own,
// and sets stuck that way once kept a whole local run waiting for an hour. The default stays well above the
// slowest healthy set: codex-harness takes up to about 340 s on CI and up to about 1340 s on a loaded local machine.
// It bounds the whole set process instead of using node's --test-timeout: given to node --test, that caps each file as a
// whole, cutting a file whose tests together run longer even when each has a longer timeout of its own.
const limit = process.env.BOT_TEST_SET_TIMEOUT ? Number(process.env.BOT_TEST_SET_TIMEOUT) : 1800;
if (!Number.isFinite(limit) || limit <= 0) fail('BOT_TEST_SET_TIMEOUT must be a positive number of seconds');
const grace = 10_000; // How long a stopped set has between SIGTERM and SIGKILL.

let plan, shard;
try {
  const match = shardArg === undefined ? null : /^(\d+)\/(\d+)$/.exec(shardArg);
  if (shardArg !== undefined && !match) fail(usage);
  plan = planShards(discoverSets(picked.length ? picked : undefined), match ? Number(match[2]) : 1);
  const index = match ? Number(match[1]) : 1;
  if (index < 1 || index > plan.shards.length) fail(usage);
  shard = plan.shards[index - 1];
} catch (error) { fail(error.message); }
const sets = new Map(shard.sets.map(set => [set.name, set]));

mkdirSync('.tmp', { recursive: true });
// The longest sets of the last run start first, so that no long set is left running alone at the end; sets without a
// recorded duration (new ones, or every set on a fresh checkout) fall back to their checked-in (or byte-estimated)
// weight from test-set-weights.json, regardless of whether --shard is set.
const timings = resolve('.tmp/test-set-durations.json'), previous = (() => { try { return JSON.parse(readFileSync(timings, 'utf8')); } catch { return {}; } })();
const rank = set => previous[set.name] ?? set.weight;
const orderedSets = [...sets.values()].sort((a, b) => rank(b) - rank(a) || b.size - a.size || a.name.localeCompare(b.name, 'en'));
const exclusiveSets = orderedSets.filter(set => set.exclusive);
const parallelSets = orderedSets.filter(set => !set.exclusive);

// Pure unit test files (no PostgreSQL, no process/env/global mutation, no subprocess spawns, no explicit test-set
// grouping) can share one Node.js process via ut-batch-runner.mjs to eliminate 100+ cold starts while preserving exact
// per-set TAP counts, timings, network-guard attribution and BOT_TEST_REPORT compatibility.
const nonBatchablePattern = new RegExp([
  'openStore|fixtureStore|testDatabase|managerDatabase|storeDatabase|BOT_TEST_DATABASE|test-sets\\.mjs|postgres',
  'process\\.env\\b|process\\.chdir|process\\.exit|process\\.on|process\\.once',
  'child_process|spawn|execFile|execSync|fork\\(',
  'configure[A-Z]|syncBuiltinESMExports|globalThis\\.|Date\\.now\\s*=|\\.prototype\\b|Object\\.defineProperty',
  'fixtures\\/(?:helpers|channel-fixture|management-fixture|project-manager-fixture|agent-tools-fixture|store|identity-copies)',
  '^\\/\\/\\s*test-set:',
  '^after\\s*\\(|\\bimport\\s*\\{[^}]*\\bafter\\b',
].join('|'), 'm');
const isBatchablePureUt = set => {
  if (process.env.BOT_TEST_NO_UT_BATCH === '1') return false;
  if (set.files.length !== 1 || !set.files[0].startsWith('test/ut/')) return false;
  try { return !nonBatchablePattern.test(readFileSync(set.files[0], 'utf8')); } catch { return false; }
};

const batchableUt = parallelSets.filter(isBatchablePureUt);
const useUtBatching = batchableUt.length >= 2;
const batchableNames = new Set(useUtBatching ? batchableUt.map(s => s.name) : []);
const workItems = [];
for (const set of parallelSets) {
  if (!batchableNames.has(set.name)) workItems.push({ kind: 'set', set, rank: rank(set) });
}
if (useUtBatching) {
  for (let i = 0; i < batchableUt.length; i += UT_BATCH_SIZE) {
    const chunk = batchableUt.slice(i, i + UT_BATCH_SIZE);
    workItems.push({
      kind: 'ut-batch',
      id: `ut-batch-${Math.floor(i / UT_BATCH_SIZE) + 1}`,
      sets: chunk,
      rank: chunk.reduce((sum, s) => sum + rank(s), 0),
    });
  }
}
const queue = workItems.sort((a, b) => b.rank - a.rank);
const run = mkdtempSync(resolve('.tmp/tests-')), guard = new URL('./test-network-guard.mjs', import.meta.url).href;
const batchRunner = fileURLToPath(new URL('./ut-batch-runner.mjs', import.meta.url));
const began = Date.now(), seconds = at => ((at - began) / 1000).toFixed(1), results = [], children = new Set();
let active = 0, peak = 0, stopping = false;
// One PostgreSQL server and template databases for every set of this run (test/framework/postgres.mjs).
const database = await testRunDatabase();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopping = true; database.stopSync(); for (const child of children) stop(child, signal); });
console.log(`# ${sets.size} test sets, up to ${jobs} at a time, in ${run}; a set still running after ${limit}s is stopped (BOT_TEST_SET_TIMEOUT)`);
// #973: without the runner's dependencies role-conversation stops at pi_runtime_unavailable and integration-engine at
// waiting_environment, and neither error names the missing install step, so a full local run reads as two
// implementation regressions. Say it next to the banner, before any red is read, and stay silent when the SDK is
// there. BOT_RUNNER_DIR is the directory to check (default `runner`); the test that pins this line points it elsewhere.
const runnerDir = process.env.BOT_RUNNER_DIR || 'runner';
if (!existsSync(join(runnerDir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json')))
  console.log(`# runner dependencies missing under ${runnerDir}/node_modules: role-conversation (test/st/src/roles/role-conversation.test.mjs) and integration-engine (test/st/src/tasks/integration-engine.test.mjs) fail for that reason\n`
    + '#   install them with: npm ci --prefix runner --omit=dev --ignore-scripts   (CONTRIBUTING.md)');

function baseChildEnv(root, network) {
  const env = { ...process.env, ...database.env, BOT_TEST_SET_ROOT: root,
    BOT_GITHUB_PACING_DISABLED: process.env.BOT_GITHUB_PACING_DISABLED ?? '1',
    TMPDIR: join(root, 'tmp'), HOME: join(root, 'home'), BOT_TEST_NETWORK_LOG: network,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=${guard}`.trim() };
  // Removed so that programs following the XDG layout fall back to the set's HOME, and nothing prefers TMP over TMPDIR.
  for (const name of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'TMP', 'TEMP']) delete env[name];
  // Nested runner tests must not write over the parent shard's artifacts or share outer worker DB slots.
  for (const name of [
    'BOT_TEST_REPORT', 'BOT_TEST_SUMMARY', 'BOT_TEST_SHARD',
    'BOT_TEST_DATABASE_SLOT_CONTROL', 'BOT_TEST_DATABASE_SLOT_CONTROL_READY',
    'BOT_TEST_DATABASE_SLOT_MANAGER', 'BOT_TEST_DATABASE_SLOT_MANAGER_READY',
    'BOT_TEST_DATABASE_MARKER',
  ]) delete env[name];
  mkdirSync(env.TMPDIR, { recursive: true }); mkdirSync(env.HOME);
  return env;
}

async function runSet(set, slot) {
  const root = join(run, set.name), network = join(root, 'network.log'), marker = join(root, 'pg-usage.log');
  const prefix = `t_${createHash('sha256').update(set.name).digest('hex').slice(0, 10)}`;
  const env = { ...baseChildEnv(root, network), BOT_TEST_DATABASE_PREFIX: prefix, BOT_TEST_SET: set.name, BOT_TEST_DATABASE_MARKER: marker };
  if (database.poolEnabled && slot) {
    env.BOT_TEST_DATABASE_SLOT_CONTROL = slot.controlName;
    env.BOT_TEST_DATABASE_SLOT_CONTROL_READY = slot.controlReady ? '1' : '0';
    env.BOT_TEST_DATABASE_SLOT_MANAGER = slot.managerName;
    env.BOT_TEST_DATABASE_SLOT_MANAGER_READY = slot.managerReady ? '1' : '0';
  }
  const start = Date.now(), output = [];
  // Windows cannot keep the detached process group: measured on Win11 (GetConsoleCP), detached:true defeats
  // windowsHide:true there (DETACHED_PROCESS wins, the set process gets no console), so every node --test file
  // child it spawns allocates a new, visible console window — the popup flood. Windows therefore drops detached
  // and takes the hidden console windowsHide creates instead, which every descendant inherits; its process-tree
  // cleanup switches to taskkill /T /F (stop, settle). POSIX keeps the detached process group unchanged.
  const child = spawn(process.execPath, ['--test', '--test-reporter=tap', '--test-concurrency=1', ...set.files],
    { env, windowsHide: true, detached: !isWindows, stdio: ['ignore', 'pipe', 'pipe'] });
  child.setRoot = root;
  children.add(child); active++; peak = Math.max(peak, active);
  child.stdout.on('data', chunk => output.push(chunk)); child.stderr.on('data', chunk => output.push(chunk));
  let timedOut = false;
  // setTimeout fires at once for delays above 2^31-1 ms, so a very large limit is held at that (about 24 days).
  const timer = setTimeout(() => {
    timedOut = true;
    process.stdout.write(`# set ${set.name} still running after ${limit}s: stopping it (SIGTERM, SIGKILL after ${grace / 1000}s)\n`);
    stop(child, 'SIGTERM');
  }, Math.min(limit * 1000, 2 ** 31 - 1));
  const code = await new Promise(done => child.on('close', (code, signal) => done(code ?? signal)));
  clearTimeout(timer);
  const reaped = settle(child);
  children.delete(child); active--;
  const text = Buffer.concat(output).toString(), blocked = existsSync(network) ? readFileSync(network, 'utf8') : '', counts = {};
  // node --test ends its TAP output with "# tests N", "# pass N", ... for everything it ran. A stopped one prints the
  // tests that finished and no totals.
  for (const [, key, value] of text.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)) counts[key] = Number(value);
  const ok = code === 0 && !blocked && !timedOut;
  // Reset worker-slot databases used by this set (fail-closed DROP if DDL-dirty) and drop any overflow prefix DBs.
  // Sets that passed without touching PostgreSQL write no marker and skip database cleanup completely.
  const usageTags = existsSync(marker) ? new Set(readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean)) : null;
  if (database.poolEnabled && slot) {
    if (usageTags?.has('slot:control') || (!ok && slot.controlReady)) {
      slot.controlReady = await database.resetSlot(slot.controlName);
    }
    if (usageTags?.has('slot:manager') || (!ok && slot.managerReady)) {
      slot.managerReady = await database.resetSlot(slot.managerName);
    }
  }
  if (!database.poolEnabled || !ok || usageTags?.has('overflow')) {
    await database.dropPrefix(prefix).catch(error => process.stdout.write(`# set ${set.name}: dropping its databases failed: ${error.message}\n`));
  }
  const state = ok ? 'passed' : timedOut ? `failed (timed out after ${limit}s)` : code !== 0 ? `failed (exit ${code})` : 'failed (connected outside loopback)';
  const result = { set, ok, state, start, end: Date.now(), counts };
  results.push(result);
  // A set's output is printed in one piece when it finishes, so the output of sets that ran together never interleaves.
  process.stdout.write(`# set ${set.name} (${set.files.join(' ')}) ${result.state}, +${seconds(start)}s to +${seconds(result.end)}s\n${text}`
    + (reaped && !timedOut && !stopping ? `# set ${set.name}: reaped ${reaped} stray process(es) after exit\n` : '')
    + (blocked ? `# connections outside loopback, blocked by test/framework/test-network-guard.mjs:\n${blocked.trimEnd().replace(/^/gm, '#   ')}\n` : ''));
  if (ok) rmSync(root, { recursive: true, force: true });
}

async function runUtBatch(batch, slot) {
  const root = join(run, batch.id), network = join(root, 'network.log');
  const env = { ...baseChildEnv(root, network), BOT_TEST_SET: batch.id };
  const manifestPath = join(root, 'manifest.json'), reportPath = join(root, 'report.json');
  writeFileSync(manifestPath, JSON.stringify(batch.sets.map(set => ({ name: set.name, file: set.files[0] }))));
  const start = Date.now(), output = [];
  const child = spawn(process.execPath, [batchRunner, manifestPath, reportPath],
    { env, windowsHide: true, detached: !isWindows, stdio: ['ignore', 'pipe', 'pipe'] });
  child.setRoot = root;
  children.add(child); active++; peak = Math.max(peak, active);
  child.stdout.on('data', chunk => output.push(chunk)); child.stderr.on('data', chunk => output.push(chunk));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    process.stdout.write(`# set ${batch.id} still running after ${limit}s: stopping it (SIGTERM, SIGKILL after ${grace / 1000}s)\n`);
    stop(child, 'SIGTERM');
  }, Math.min(limit * 1000, 2 ** 31 - 1));
  const code = await new Promise(done => child.on('close', (code, signal) => done(code ?? signal)));
  clearTimeout(timer);
  const reaped = settle(child);
  children.delete(child); active--;
  const end = Date.now();
  const rawOutput = Buffer.concat(output).toString();
  const report = !timedOut && existsSync(reportPath) ? (() => { try { return JSON.parse(readFileSync(reportPath, 'utf8')); } catch { return null; } })() : null;
  const batchBlocked = existsSync(network) ? readFileSync(network, 'utf8') : '';
  const unattributedNetwork = Boolean(batchBlocked && report?.sets && !report.sets.some(item => item.blocked));
  const unexpectedExit = Boolean(code !== 0 && report?.sets?.every(item => item.ok));
  if (!report || report.summaryMismatch || !Array.isArray(report.sets) || report.sets.length !== batch.sets.length || unattributedNetwork || unexpectedExit) {
    // Process crashed, timed out, or summary mismatched: fall back to solo execution so failure attribution is exact
    // (unless stopping or timed out, in which case record failure directly).
    if (!timedOut && !stopping) {
      rmSync(root, { recursive: true, force: true });
      for (const set of batch.sets) {
        if (stopping) break;
        await runSet(set, slot);
      }
      return;
    }
    for (const set of batch.sets) {
      const state = timedOut ? `failed (timed out after ${limit}s)` : `failed (exit ${code})`;
      results.push({ set, ok: false, state, start, end, counts: {} });
      process.stdout.write(`# set ${set.name} (${set.files.join(' ')}) ${state}, +${seconds(start)}s to +${seconds(end)}s\n${rawOutput}`);
    }
    return;
  }
  const setByName = new Map(batch.sets.map(set => [set.name, set]));
  let allOk = code === 0 && !batchBlocked;
  for (const item of report.sets) {
    const set = setByName.get(item.name);
    const blocked = item.blocked || '';
    const ok = item.ok && !blocked && (code === 0 || item.counts.fail === 0);
    if (!ok) allOk = false;
    const itemStart = item.startedAt ?? start;
    const itemEnd = item.endedAt ?? (itemStart + Math.round(item.durationMs || 0));
    const state = ok ? 'passed' : blocked ? 'failed (connected outside loopback)' : `failed (exit ${code || 1})`;
    results.push({ set, ok, state, start: itemStart, end: itemEnd, counts: item.counts });
    process.stdout.write(`# set ${set.name} (${set.files.join(' ')}) ${state}, +${seconds(itemStart)}s to +${seconds(itemEnd)}s\n${item.text}`
      + (blocked ? `# connections outside loopback, blocked by test/framework/test-network-guard.mjs:\n${blocked.trimEnd().replace(/^/gm, '#   ')}\n` : ''));
  }
  if (reaped && !timedOut && !stopping) process.stdout.write(`# set ${batch.id}: reaped ${reaped} stray process(es) after exit\n`);
  if (allOk) rmSync(root, { recursive: true, force: true });
}

const workerCount = Math.min(jobs, queue.length || 1);
const slots = Array.from({ length: workerCount }, (_, workerIndex) => database.poolEnabled ? {
  controlName: `s_${database.runTag}_${workerIndex}_c`,
  controlReady: false,
  managerName: `s_${database.runTag}_${workerIndex}_m`,
  managerReady: false,
} : null);
// Wall-clock benchmarks need an idle pool. Use the same slot, cleanup and reporting as ordinary sets.
for (const set of exclusiveSets) {
  if (stopping) break;
  await runSet(set, slots[0]);
}
await Promise.all(slots.map(async slot => {
  while (queue.length && !stopping) {
    const item = queue.shift();
    if (item.kind === 'ut-batch') await runUtBatch(item, slot);
    else await runSet(item.set, slot);
  }
}));
await database.stop();

writeFileSync(`${timings}.${process.pid}`, JSON.stringify({ ...previous, ...Object.fromEntries(results.map(r => [r.set.name, (r.end - r.start) / 1000])) }));
renameSync(`${timings}.${process.pid}`, timings);
const total = key => results.reduce((sum, r) => sum + (r.counts[key] || 0), 0), failed = results.filter(r => !r.ok);
console.log(`# ${results.length} of ${sets.size} test sets ran, at most ${peak} at the same time, in ${seconds(Date.now())}s`);
console.log(`# start and end of each set, in seconds after ${new Date(began).toISOString()}:`);
for (const r of [...results].sort((a, b) => a.start - b.start || a.end - b.end)) console.log(`#   ${r.set.name.padEnd(28)} ${seconds(r.start).padStart(6)} ${seconds(r.end).padStart(6)}  ${r.state}`);
console.log(['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'].map(key => `# ${key} ${total(key)}`).join('\n'));
// BOT_TEST_SUMMARY: where to write the same totals as named numbers (the simple JSON format the public board charts
// scheduled runs from, #938). Nightly uploads it as an artifact.
if (process.env.BOT_TEST_SUMMARY) writeFileSync(process.env.BOT_TEST_SUMMARY, JSON.stringify({ metrics: [
  ...['tests', 'pass', 'fail', 'cancelled', 'skipped'].map(key => ({ name: key, value: total(key), unit: 'count' })),
  { name: 'failed sets', value: failed.length + sets.size - results.length, unit: 'count' },
  { name: 'duration', value: Math.round((Date.now() - began) / 1000), unit: 's' }] }, null, 2) + '\n');
const endedAt = Date.now();
if (process.env.BOT_TEST_REPORT) mkdirSync(dirname(process.env.BOT_TEST_REPORT), { recursive: true });
if (process.env.BOT_TEST_REPORT) writeFileSync(process.env.BOT_TEST_REPORT, JSON.stringify({ version: 1, planHash: plan.hash, corpusHash: plan.corpusHash,
  revision: process.env.GITHUB_SHA ?? null, runId: process.env.GITHUB_RUN_ID ?? null, attempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1),
  shard: { index: shard.index, total: plan.shards.length }, jobs, seconds: (endedAt - began) / 1000, startedAt: began, endedAt,
  machine: { cpu: cpus()[0]?.model || 'unknown', parallelism: availableParallelism(), node: process.version, image: process.env.ImageVersion ?? null },
  sets: results.map(r => ({ name: r.set.name, files: r.set.files, ok: r.ok, counts: r.counts, seconds: (r.end - r.start) / 1000 })) }, null, 2) + '\n');
if (failed.length || results.length < sets.size) { console.log(`# failed sets: ${failed.map(r => r.set.name).join(' ') || 'none'}; their files stay in ${run}`); process.exitCode = 1; }
else rmSync(run, { recursive: true, force: true });

// Stops a set's node --test process and every process started by it, including detached helpers that were reparented
// to PID 1 (such as runner/harness-entry.mjs, runner/pi-entry.mjs or background commands whose one-shot launcher already
// exited). Each set runs in its own detached process group (-child.pid) and owns a unique root directory under .tmp/tests-*,
// so matching process-tree descendants, process-group members, and processes tagged with that root catches escaped helpers
// without touching sibling sets or unrelated host processes.
function stop(child, signal) {
  if (isWindows) {
    winTreeKill(child);
    child.killer ??= setTimeout(() => {
      winTreeKill(child);
      child.stdout.destroy(); child.stderr.destroy();
    }, grace);
    return;
  }
  const running = child.exitCode === null && child.signalCode === null;
  const { pids, groups } = collectSetProcesses(child, running);
  child.tree = [...new Set([...(child.tree || []), ...pids])];
  child.groups = [...new Set([...(child.groups || []), ...groups])];
  if (child.pid) send(-child.pid, signal);
  for (const pgid of groups) send(-pgid, signal);
  for (const pid of pids) send(pid, signal);
  child.killer ??= setTimeout(() => {
    const stillRunning = child.exitCode === null && child.signalCode === null;
    const now = collectSetProcesses(child, stillRunning);
    if (child.pid) send(-child.pid, 'SIGKILL');
    for (const pgid of new Set([...now.groups, ...(child.groups || [])])) send(-pgid, 'SIGKILL');
    for (const pid of new Set([...now.pids, ...(child.tree || [])])) send(pid, 'SIGKILL');
    child.stdout.destroy(); child.stderr.destroy();
  }, grace);
}

// After a set has closed (normally, on failure, on timeout or on interrupt): nothing it started may outlive it.
function settle(child) {
  clearTimeout(child.killer);
  if (isWindows) { winTreeKill(child); return 0; }
  if (child.pid) send(-child.pid, 'SIGKILL');
  const { pids, groups } = collectSetProcesses(child, false);
  for (const pgid of new Set([...groups, ...(child.groups || [])])) send(-pgid, 'SIGKILL');
  const targets = new Set([...pids, ...(child.tree || [])]);
  targets.delete(child.pid);
  for (const pid of targets) send(pid, 'SIGKILL');
  return pids.filter(pid => pid !== child.pid).length;
}

function matchesSetRoot(pid, root, rootPrefix, envMarker) {
  try {
    const rawEnv = readFileSync(`/proc/${pid}/environ`, 'utf8');
    for (const entry of rawEnv.split('\0')) {
      if (entry === envMarker) return true;
      const eq = entry.indexOf('=');
      if (eq > 0) {
        const val = entry.slice(eq + 1);
        if (val === root || val.startsWith(rootPrefix)) return true;
      }
    }
  } catch { /* exited or unreadable */ }
  try {
    const rawCmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    for (const arg of rawCmd.split('\0')) {
      if (arg === root || arg.startsWith(rootPrefix) || arg.includes(rootPrefix)) return true;
    }
  } catch { /* exited or unreadable */ }
  return false;
}

// Finds every live process belonging to a test set: its process tree, its process group, and (on Linux) any detached
// process reparented to init whose environment or command line references the set's unique root directory.
function collectSetProcesses(child, includeRootPid) {
  let listing;
  try { listing = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,uid='], { encoding: 'utf8' }); } catch { return { pids: [], groups: [] }; }
  const rows = [], byPid = new Map(), below = new Map();
  for (const line of listing.trim().split('\n')) {
    const [pid, ppid, pgid, uid] = line.trim().split(/\s+/).map(Number);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    const row = { pid, ppid, pgid, uid };
    rows.push(row); byPid.set(pid, row);
    if (!below.has(ppid)) below.set(ppid, []);
    below.get(ppid).push(pid);
  }
  // Never signal this runner or any ancestor process/group.
  const excluded = new Set([process.pid]), excludedGroups = new Set();
  for (let cur = process.pid; cur > 1;) {
    excluded.add(cur);
    const info = byPid.get(cur);
    if (!info) break;
    if (info.pgid > 1) excludedGroups.add(info.pgid);
    if (excluded.has(info.ppid)) break;
    cur = info.ppid;
  }
  const found = new Set();
  const addTree = startPid => {
    for (let i = 0, next = [startPid]; i < next.length; i++) {
      for (const kid of below.get(next[i]) || []) {
        if (!excluded.has(kid) && !found.has(kid)) { found.add(kid); next.push(kid); }
      }
    }
  };
  if (child.pid) {
    if (includeRootPid && byPid.has(child.pid) && !excluded.has(child.pid)) found.add(child.pid);
    addTree(child.pid);
    for (const row of rows) {
      if (row.pgid === child.pid && !excluded.has(row.pid)) { found.add(row.pid); addTree(row.pid); }
    }
  }
  const root = child.setRoot;
  if (hasProc && root) {
    const rootPrefix = `${root}/`, envMarker = `BOT_TEST_SET_ROOT=${root}`;
    for (const row of rows) {
      if (excluded.has(row.pid) || found.has(row.pid)) continue;
      if (myUid !== null && row.uid !== myUid) continue;
      if (matchesSetRoot(row.pid, root, rootPrefix, envMarker)) {
        found.add(row.pid);
        addTree(row.pid);
      }
    }
  }
  const groups = new Set();
  for (const pid of found) {
    const row = byPid.get(pid);
    if (row && row.pgid === pid && row.pgid > 1 && !excludedGroups.has(row.pgid)) groups.add(row.pgid);
  }
  return { pids: [...found], groups: [...groups] };
}

function send(pid, signal) { try { process.kill(pid, signal); } catch { /* already gone */ } }

// Windows has neither process groups nor /proc: taskkill /T /F ends the set's whole process tree, anchored at the
// set's node --test process (never detached there, so its pid is the tree root and no reused-pid window opens
// while the ChildProcess object is still reporting that pid).
function winTreeKill(child) {
  if (child.pid) try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ }
}

function fail(message) { console.error(message); process.exit(2); }
