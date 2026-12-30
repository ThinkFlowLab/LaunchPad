// Plans checks.yml execution: runner selection, shard topology, and fail-closed path-based fast paths.
//
// Security & safety model:
// - Non-gate events (workflow_call / Nightly, schedule, workflow_dispatch, or anything unexpected) ALWAYS run the full
//   suite on GitHub-hosted amd64 runners so Nightly artifacts (unit-summary, e2e-junit) and amd64 parity never drift.
// - On pull_request and merge_group, fast paths use STRICT POSITIVE WHITELISTS (never a fragile blocklist):
//   any unknown file, renamed file touching a non-whitelisted path, empty/missing diff, git error, or diff exceeding
//   MAX_FASTPATH_FILES immediately fails closed to the full suite (unit + e2e).
// - Runtime-loaded docs (docs/prompts/**, docs/agent-api.md, agent-skill/**, skills/**) and docs asserted by unit/ST
//   tests (docs/design/**/*.md, docs/features/assistants-and-channels.md, docs/features/deployment-and-operations.md)
//   are excluded from the docs-only whitelist. A static guard in test/ut/workflows/checks-plan.test.mjs enforces this
//   against the codebase regardless of how tests load files.
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const MAX_FASTPATH_FILES = 200;

export const DOCS_ONLY_EXACT = new Set([
  'AGENTS.md',
  'CONTRIBUTING.md',
  'README.md',
  'docs/README.md',
  '.github/pull_request_template.md',
]);

// Docs directly read and asserted by UT/ST tests (never by test/e2e/).
export const UNIT_ENFORCED_DOCS = new Set([
  'docs/features/assistants-and-channels.md',
  'docs/features/deployment-and-operations.md',
]);

const ROOT_README_RE = /^README(?:[.-][A-Za-z0-9._-]+)?\.md$/;
const ISSUE_TEMPLATE_RE = /^\.github\/ISSUE_TEMPLATE\/.+\.(?:md|ya?ml)$/i;
const DOCS_DESIGN_RE = /^docs\/design\/.+\.md$/;
const DOCS_FEATURES_RE = /^docs\/features\/.+\.md$/;
const DOCS_IMAGES_RE = /^docs\/images\/.+\.(?:png|jpe?g|webp|gif|svg)$/i;
const SHA_RE = /^[0-9a-f]{40}$/i;

function isSafeRepoPath(file) {
  if (typeof file !== 'string' || !file || file.startsWith('/') || file.includes('\\') || file.includes('\0')) return false;
  return !file.split('/').some(segment => segment === '' || segment === '.' || segment === '..');
}

export function isDocsOnlyFile(file) {
  if (!isSafeRepoPath(file)) return false;
  if (DOCS_ONLY_EXACT.has(file)) return true;
  if (ROOT_README_RE.test(file)) return true;
  if (ISSUE_TEMPLATE_RE.test(file)) return true;
  if (DOCS_IMAGES_RE.test(file)) return true;
  if (DOCS_FEATURES_RE.test(file) && !UNIT_ENFORCED_DOCS.has(file)) return true;
  return false;
}

// High-confidence non-browser paths: verified to have zero imports or file reads from test/e2e/.
// Design docs (docs/design/**/*.md) stay here rather than docs-only because unit tests such as
// test/ut/src/storage/storage-docs-consistency.test.mjs assert their prose directly.
// Runtime prompts (docs/prompts/**) and built-in skills (skills/**) are intentionally NOT here because
// the console UI and test/e2e/ read and render them directly.
export function isNonBrowserFile(file) {
  if (!isSafeRepoPath(file)) return false;
  if (isDocsOnlyFile(file)) return true;
  if (UNIT_ENFORCED_DOCS.has(file)) return true;
  if (DOCS_DESIGN_RE.test(file)) return true;
  if (file === 'docs/agent-api.md') return true;
  return (
    file.startsWith('agent-skill/') ||
    file.startsWith('.agents/') ||
    file.startsWith('relay/') ||
    file.startsWith('test/ut/') ||
    file.startsWith('test/st/') ||
    file.startsWith('test/docker/') ||
    file.startsWith('test/live/')
  );
}

export function classifyFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return { tier: 'full', runUnit: true, runE2e: true, reason: 'missing or empty changed file list (fail-closed)' };
  }
  const unique = [...new Set(files)];
  if (unique.length > MAX_FASTPATH_FILES) {
    return {
      tier: 'full',
      runUnit: true,
      runE2e: true,
      reason: `changed file count (${unique.length}) exceeds fast-path cap (${MAX_FASTPATH_FILES}) (fail-closed)`,
    };
  }
  if (unique.every(isDocsOnlyFile)) {
    return {
      tier: 'docs-only',
      runUnit: false,
      runE2e: false,
      reason: `all ${unique.length} changed file(s) match static docs/templates whitelist`,
    };
  }
  if (unique.every(isNonBrowserFile)) {
    return {
      tier: 'no-e2e',
      runUnit: true,
      runE2e: false,
      reason: `all ${unique.length} changed file(s) match non-browser whitelist (unit/st/relay/agent-skill/docs)`,
    };
  }
  return {
    tier: 'full',
    runUnit: true,
    runE2e: true,
    reason: 'changes include runtime, browser, framework, or workflow files',
  };
}

function shardsJson(count) {
  return `[${Array.from({ length: count }, (_, i) => i + 1).join(',')}]`;
}

function sanitizeLine(text) {
  return String(text ?? '').replace(/[\r\n]+/g, ' ').trim();
}

export function planChecks({ eventName, isFork = false, arm64Var = '', files = null, diffError = null }) {
  const isGate = eventName === 'pull_request' || eventName === 'merge_group';
  let runner = 'ubuntu-latest';
  let shell = 'bash -e {0}';
  let unitTotal = 2;
  let unitJobs = 4;
  let e2eTotal = 1;
  let e2eWorkers = 4;

  if (isGate) {
    if (!isFork && arm64Var !== 'off') {
      // The arm64 scale set caps at 10 concurrent pods: 3 unit + 2 e2e = 5 pods per full run,
      // allowing two full PR/merge_group runs concurrently without pod starvation.
      runner = 'ubuntu-2604-arm64';
      shell = 'runuser -u ci -- env HOME=/home/ci bash -e {0}';
      unitTotal = 3;
      unitJobs = 16;
      e2eTotal = 2;
      e2eWorkers = 12;
    } else {
      unitTotal = 4;
      unitJobs = 4;
      e2eTotal = 2;
      e2eWorkers = 4;
    }
  }

  let decision;
  if (!isGate) {
    decision = {
      tier: 'full',
      runUnit: true,
      runE2e: true,
      reason: `non-gate event (${eventName || 'unknown'}) always runs full suite`,
    };
  } else if (diffError) {
    decision = {
      tier: 'full',
      runUnit: true,
      runE2e: true,
      reason: `diff unavailable: ${sanitizeLine(diffError)} (fail-closed)`,
    };
  } else {
    decision = classifyFiles(files);
  }

  // Only gate runs share a single x64 prebuilt dist artifact so Nightly keeps its artifact list untouched.
  const runBuild = isGate && (decision.runUnit || decision.runE2e);

  return {
    runner,
    shell,
    'unit-shards': shardsJson(unitTotal),
    'unit-total': String(unitTotal),
    'unit-jobs': String(unitJobs),
    'e2e-shards': shardsJson(e2eTotal),
    'e2e-total': String(e2eTotal),
    'e2e-workers': String(e2eWorkers),
    'run-unit': String(decision.runUnit),
    'run-e2e': String(decision.runE2e),
    'run-build': String(runBuild),
    tier: decision.tier,
    reason: sanitizeLine(decision.reason),
  };
}

function runGit(args, { cwd, env, timeout = 30_000 } = {}) {
  return spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout });
}

function gitFetchEnv(cwd, baseEnv) {
  const token = baseEnv?.GITHUB_TOKEN;
  if (!token) return baseEnv;
  const remote = runGit(['remote', 'get-url', 'origin'], { cwd, env: baseEnv });
  const serverUrl = (baseEnv.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
  if (remote.status !== 0 || !remote.stdout.trim().startsWith(`${serverUrl}/`)) return baseEnv;
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {
    ...baseEnv,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${serverUrl}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

function hasLocalCommit(sha, opts) {
  return runGit(['cat-file', '-e', `${sha}^{commit}`], opts).status === 0;
}

function ensureBaseCommit(sha, opts) {
  if (!SHA_RE.test(sha || '')) return { ok: false, error: 'missing or invalid base SHA' };
  if (hasLocalCommit(sha, opts)) return { ok: true };
  const fetchOpts = { ...opts, env: gitFetchEnv(opts.cwd, opts.env) };
  let fetched = runGit(['fetch', '--no-tags', '--filter=blob:none', '--depth=1', 'origin', sha], fetchOpts);
  if (fetched.status !== 0) {
    fetched = runGit(['fetch', '--no-tags', '--depth=1', 'origin', sha], fetchOpts);
  }
  if (fetched.status !== 0 || !hasLocalCommit(sha, opts)) {
    return { ok: false, error: `failed to fetch base commit ${sha.slice(0, 12)}` };
  }
  return { ok: true };
}

function diffTrees(baseRef, headRef, opts) {
  // --no-renames reports renamed files as both deleted old path and added new path, preventing rename bypasses.
  const diff = runGit(['diff', '--no-renames', '--name-only', '-z', baseRef, headRef], opts);
  if (diff.status !== 0) return { files: null, error: `git diff failed: ${sanitizeLine(diff.stderr || `exit ${diff.status}`)}` };
  const files = diff.stdout.split('\0').filter(Boolean);
  return { files, error: null };
}

export function resolveChangedFiles({ eventName, baseSha = '', headSha = '', cwd = process.cwd(), env = process.env }) {
  if (eventName !== 'pull_request' && eventName !== 'merge_group') {
    return { files: null, error: null };
  }
  const opts = { cwd, env };
  const head = runGit(['rev-parse', '--verify', 'HEAD'], opts);
  if (head.status !== 0) return { files: null, error: 'unable to resolve HEAD' };
  const actualHead = head.stdout.trim();
  if (headSha && (!SHA_RE.test(headSha) || actualHead.toLowerCase() !== headSha.toLowerCase())) {
    return { files: null, error: 'checked-out HEAD does not match expected event SHA' };
  }

  if (eventName === 'pull_request') {
    // GitHub Actions checks out the synthetic 2-parent merge commit refs/pull/<n>/merge.
    // With fetch-depth: 2, HEAD^1 is the exact base commit merged against and HEAD is the tested tree.
    const parents = runGit(['rev-list', '--parents', '-n', '1', 'HEAD'], opts);
    if (parents.status === 0) {
      const shas = parents.stdout.trim().split(/\s+/).filter(Boolean);
      if (shas.length === 3 && hasLocalCommit(shas[1], opts)) {
        return diffTrees(shas[1], 'HEAD', opts);
      }
    }
    const ensured = ensureBaseCommit(baseSha, opts);
    if (!ensured.ok) return { files: null, error: ensured.error };
    return diffTrees(baseSha, 'HEAD', opts);
  }

  // merge_group checks out the temporary queue branch built directly on top of merge_group.base_sha.
  const ensured = ensureBaseCommit(baseSha, opts);
  if (!ensured.ok) return { files: null, error: ensured.error };
  return diffTrees(baseSha, 'HEAD', opts);
}

export function formatGitHubOutput(outputs) {
  return Object.entries(outputs)
    .map(([key, value]) => {
      const text = String(value);
      if (/[\r\n]/.test(text)) throw new Error(`Output ${key} contains newline`);
      return `${key}=${text}`;
    })
    .join('\n') + '\n';
}

function main() {
  const eventName = process.env.EVENT_NAME || process.env.GITHUB_EVENT_NAME || '';
  const isFork = process.env.FORK === 'true';
  const arm64Var = process.env.ARM64 || '';
  const baseSha = process.env.BASE_SHA || '';
  const headSha = process.env.HEAD_SHA || '';

  const { files, error } = resolveChangedFiles({ eventName, baseSha, headSha, cwd: process.cwd(), env: process.env });
  const outputs = planChecks({ eventName, isFork, arm64Var, files, diffError: error });
  const formatted = formatGitHubOutput(outputs);

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, formatted);
  }
  process.stdout.write(formatted);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const summary = [
      '### CI Plan',
      `- **Tier**: \`${outputs.tier}\` (${outputs.reason})`,
      `- **Runner**: \`${outputs.runner}\``,
      `- **Run**: build=\`${outputs['run-build']}\`, unit=\`${outputs['run-unit']}\` (${outputs['unit-total']}×${outputs['unit-jobs']}), e2e=\`${outputs['run-e2e']}\` (${outputs['e2e-total']}×${outputs['e2e-workers']})`,
      files ? `- **Changed files**: ${files.length}` : '',
    ].filter(Boolean).join('\n') + '\n';
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
