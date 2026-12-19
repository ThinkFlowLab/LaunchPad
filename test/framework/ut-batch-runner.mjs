// Runs a batch of pure test/ut/*.test.mjs files sequentially inside a single Node.js process (`isolation: 'none'`),
// sharing V8 module compilation and test-network-guard.mjs startup while recording exact per-set TAP counts, durations,
// failures and network-guard attributions back to test/framework/test-sets.mjs.
import { run } from 'node:test';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inspect } from 'node:util';

const [manifestPath, reportPath] = process.argv.slice(2);
if (!manifestPath || !reportPath) {
  console.error('usage: node test/framework/ut-batch-runner.mjs <manifest.json> <report.json>');
  process.exit(2);
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const networkLog = process.env.BOT_TEST_NETWORK_LOG || '';
const byPath = new Map();
for (const entry of manifest) {
  const abs = resolve(entry.file);
  byPath.set(abs, {
    name: entry.name,
    file: entry.file,
    abs,
    counts: { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 },
    durationMs: 0,
    startedAt: null,
    endedAt: null,
    suiteFailed: false,
    lines: [],
    blocked: '',
  });
}

let networkOffset = 0;
let activeEntry = null;
const readNetworkDelta = () => {
  if (!networkLog || !existsSync(networkLog)) return '';
  const size = statSync(networkLog).size;
  if (size <= networkOffset) return '';
  const buf = readFileSync(networkLog);
  const text = buf.subarray(networkOffset).toString('utf8');
  networkOffset = buf.length;
  return text;
};

const formatFailure = (name, error) => {
  const detail = error instanceof Error ? (error.stack || error.message) : inspect(error, { depth: 4 });
  return `not ok - ${name}\n${String(detail).replace(/^/gm, '  # ')}`;
};

let summary = null;
const stream = run({ files: manifest.map(entry => resolve(entry.file)), isolation: 'none', concurrency: false });
for await (const event of stream) {
  const fileKey = event.data?.file || (byPath.has(event.data?.name) ? event.data.name : null);
  const entry = (fileKey && byPath.get(fileKey)) || activeEntry;

  if (event.type === 'test:start' && entry) {
    activeEntry = entry;
    entry.startedAt ??= Date.now();
  }

  if (event.type === 'test:pass' || event.type === 'test:fail') {
    const target = (fileKey && byPath.get(fileKey)) || activeEntry;
    if (target) {
      target.startedAt ??= Date.now();
      target.endedAt = Date.now();
      const extraBlocked = readNetworkDelta();
      if (extraBlocked) target.blocked += extraBlocked;

      const isSuite = event.data?.details?.type === 'suite';
      if (event.data?.nesting === 0 && typeof event.data?.details?.duration_ms === 'number') {
        target.durationMs += event.data.details.duration_ms;
      }
      if (!isSuite) {
        target.counts.tests++;
        if (event.data?.skip !== undefined) {
          target.counts.skipped++;
          target.lines.push(`ok ${target.counts.tests} - ${event.data.name} # SKIP`);
        } else if (event.data?.todo !== undefined) {
          target.counts.todo++;
          target.lines.push(`ok ${target.counts.tests} - ${event.data.name} # TODO`);
        } else if (event.type === 'test:pass') {
          target.counts.pass++;
          target.lines.push(`ok ${target.counts.tests} - ${event.data.name}`);
        } else if (event.data?.details?.error?.failureType === 'cancelledByParent') {
          target.counts.cancelled++;
          target.lines.push(formatFailure(event.data.name, event.data?.details?.error));
        } else {
          target.counts.fail++;
          target.lines.push(formatFailure(event.data.name, event.data?.details?.error));
        }
      } else if (event.type === 'test:fail') {
        target.suiteFailed = true;
        target.lines.push(formatFailure(event.data.name, event.data?.details?.error));
      }
    }
  } else if (event.type === 'test:stderr' || event.type === 'test:stdout') {
    const target = (fileKey && byPath.get(fileKey)) || activeEntry;
    if (target && event.data?.message) {
      target.lines.push(String(event.data.message).trimEnd().replace(/^/gm, '# '));
    }
  } else if (event.type === 'test:summary' && !event.data?.file) {
    summary = event.data?.counts ?? null;
  }
}

const trailingBlocked = readNetworkDelta();
if (trailingBlocked && activeEntry) activeEntry.blocked += trailingBlocked;

let anyFailed = false;
const sets = [];
for (const entry of byPath.values()) {
  const ok = !entry.suiteFailed && entry.counts.fail === 0 && entry.counts.cancelled === 0 && !entry.blocked;
  if (!ok) anyFailed = true;
  const tapText = [
    ...entry.lines,
    `1..${entry.counts.tests}`,
    `# tests ${entry.counts.tests}`,
    `# pass ${entry.counts.pass}`,
    `# fail ${entry.counts.fail}`,
    `# cancelled ${entry.counts.cancelled}`,
    `# skipped ${entry.counts.skipped}`,
    `# todo ${entry.counts.todo}`,
    `# duration_ms ${entry.durationMs.toFixed(3)}`,
    '',
  ].join('\n');
  sets.push({
    name: entry.name,
    file: entry.file,
    ok,
    counts: entry.counts,
    durationMs: entry.durationMs,
    startedAt: entry.startedAt,
    endedAt: entry.endedAt,
    text: tapText,
    blocked: entry.blocked,
  });
}

// Verify batch total counts match node:test's authoritative summary.
const summed = sets.reduce((acc, s) => acc + s.counts.tests, 0);
const summaryMismatch = summary && summary.tests !== summed
  ? `batch summary count mismatch: node:test reported ${summary.tests} tests, attributed ${summed}`
  : null;
if (summaryMismatch) anyFailed = true;

writeFileSync(reportPath, JSON.stringify({ sets, summary, summaryMismatch }));
if (anyFailed) process.exitCode = 1;
