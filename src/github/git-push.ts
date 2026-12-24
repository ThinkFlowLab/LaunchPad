import { botBranchOwner } from '../review/repo.js';
import { spawn } from 'node:child_process';
import type { Store, Row } from '../storage/database.js';
import { safePath } from '../agent/common.js';

export const HEX40 = /^[a-f0-9]{40}$/i;
export const ZERO40 = '0'.repeat(40);
export const MAX_BLOB_SCAN_BYTES = 100 * 1024 * 1024; // Matches GitHub's 100 MiB single-file limit
export const MAX_TEXT_SCAN_BYTES = 2 * 1024 * 1024;
const DIRTY_SEGMENT_PATTERN = /^(?:\.DS_Store|node_modules|id_(?:rsa|ed25519)|.+\.(?:pem|key))$/i;
const ENV_SEGMENT_PATTERN = /^\.env(?:\.|$)/i;
const ALLOWED_ENV_TEMPLATE_PATTERN = /^\.env(?:\.[a-z0-9_-]+)*\.(?:example|sample|template)$/i;

/**
 * Single authoritative dirty/forbidden repository path predicate shared by the review pre-scan,
 * the controlled `push_bot_branch` gate, and deterministic candidate acceptance preflight.
 *
 * Evaluated per path segment (fail-closed):
 * - Any segment matching `.DS_Store`, `node_modules`, `id_rsa`, `id_ed25519`, `*.pem`, or `*.key` is dirty.
 * - Any directory segment matching `.env` or `.env.*` is dirty (e.g. `.env.docker.example/secret`).
 * - A filename segment matching `.env` or `.env.*` is exempt ONLY when it strictly matches
 *   `ALLOWED_ENV_TEMPLATE_PATTERN`; exempt template files still undergo full content scanning.
 */
export function isDirtyPath(filePath: string): boolean {
  if (typeof filePath !== 'string' || !filePath) return false;
  const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return false;
  const segments = normalized.split('/');
  const lastIndex = segments.length - 1;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (DIRTY_SEGMENT_PATTERN.test(segment)) return true;
    if (ENV_SEGMENT_PATTERN.test(segment)) {
      if (i < lastIndex || !ALLOWED_ENV_TEMPLATE_PATTERN.test(segment)) return true;
    }
  }
  return false;
}

export const pushBotBranchTool = {
  type: 'function',
  function: {
    name: 'push_bot_branch',
    description:
      'Push verified real Git commits from this task workspace to a bot-owned branch (bot/*) through the control plane using real `git push` (GitHub write credentials never enter the container). '
      + 'First create clean commits in the workspace with native `git add` / `git commit` (or `git merge` / `git rebase` when updating or resolving conflicts on a bot branch) and inspect `git diff <base>...HEAD`. '
      + 'The control plane scans every commit in the push range for credentials, private keys, dirty files, conflict markers, and `.github/workflows/` permissions, runs the independent QA gate (when enabled), and then executes an atomic real `git push` (with `--force-with-lease` when rebasing a bot branch). '
      + 'Returns the confirmed `branch` and `remote_sha` (identical to your local commit SHA). '
      + 'Never cite unpushed local commit SHAs in PR descriptions, comments, image captions, or file links: always call `push_bot_branch` first and cite only the confirmed `remote_sha`. '
      + 'After `push_bot_branch` succeeds, call `github_write` (`POST /pulls` to open a new PR—explicitly including `Closes #<N>` / `Fixes #<N>` in the body when resolving target Issue `#N`, or `Refs #<N>` for partial work that should not auto-close it, since the control plane does not auto-append closing keywords—or `PATCH /pulls/{n}` to keep the bot-owned PR body updated to the latest complete state while preserving any existing Issue-linking line, plus comments/labels as needed), then finish with `submit_report`.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        branch: {
          type: 'string',
          maxLength: 200,
          description: 'Optional bot branch name (must start with "bot/"). Omit to use the task\'s deterministic bot branch (existing bot PR branch, bot/issue-<N>, or bot/task-<id>).',
        },
        head_ref: {
          type: 'string',
          maxLength: 200,
          description: 'Optional local Git ref or commit SHA to push (defaults to HEAD).',
        },
        force_with_lease: {
          type: 'boolean',
          description: 'Set true ONLY when intentionally rebasing or rewriting commits on this task\'s own bot/* branch (enforces atomic remote --force-with-lease). Never use on non-bot branches.',
        },
        expected_remote_sha: {
          type: 'string',
          maxLength: 40,
          description: 'Optional optimistic concurrency check: expected current 40-hex remote SHA on the target bot branch, or "" to require the branch does not exist yet.',
        },
        test_command: {
          type: 'string',
          maxLength: 500,
          description: 'Optional verification command you ran on this commit (recorded in delivery evidence).',
        },
        summary: {
          type: 'string',
          maxLength: 4000,
          description: 'Brief summary of what this commit delivers (shown to gatekeeper QA when QA runs before push).',
        },
      },
      required: [],
    },
  },
};

export type GitRun = { stdout: Buffer; stderr: string; code: number | null };

export function runGit(
  args: string[],
  options: { cwd: string; env?: Record<string, string>; input?: Buffer | string; inputFd?: number; timeoutMs?: number } = { cwd: '.' },
): Promise<GitRun> {
  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: options.cwd,
    LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    ...options.env,
  };
  return new Promise((resolve, reject) => {
    const stdinMode = options.inputFd !== undefined ? options.inputFd : (options.input === undefined ? 'ignore' : 'pipe');
    const child = spawn('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
      cwd: options.cwd,
      env,
      stdio: [stdinMode, 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    let stderr = '';
    const timer = options.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), options.timeoutMs) : undefined;
    child.stdout?.on('data', chunk => out.push(chunk));
    child.stderr?.on('data', chunk => {
      stderr = (stderr + chunk.toString('utf8')).slice(-8000);
    });
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(out), stderr, code });
    });
    if (options.inputFd === undefined && options.input !== undefined) {
      child.stdin!.on('error', () => {});
      child.stdin!.end(options.input);
    }
  });
}

export async function checkedGit(args: string[], cwd: string, input?: Buffer | string): Promise<Buffer> {
  const res = await runGit(args, { cwd, input });
  if (res.code !== 0) {
    throw new Error(`git ${args[0]} failed: ${res.stderr.trim() || 'exit ' + res.code}`);
  }
  return res.stdout;
}

export function validateCloneUrl(url: string): URL | null {
  try {
    const parsed = new URL(url);
    if (!['https:', 'http:'].includes(parsed.protocol)) return null;
    if (!(parsed.href.startsWith('https://') || parsed.href.startsWith('http://'))) return null;
    if (parsed.username || parsed.password) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function validateBotBranchName(branch: string, defaultBranch: string, baseBranch?: string | null): string | null {
  const trimmed = branch.trim().replace(/^refs\/heads\//, '');
  if (!trimmed || trimmed.length > 200) return 'Branch name must be 1-200 characters.';
  if (!trimmed.startsWith('bot/')) return 'Only bot-owned branches (prefixed with "bot/") may be pushed.';
  if (!/^bot\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(trimmed)) return 'Branch name contains unsupported characters.';
  if (/(?:\.\.|@\{|\/\/|\/\.)/.test(trimmed) || trimmed.endsWith('/') || trimmed.endsWith('.') || trimmed.endsWith('.lock') || trimmed.includes('.lock/')) {
    return 'Branch name violates Git ref formatting rules.';
  }
  if (trimmed === defaultBranch || (baseBranch && trimmed === baseBranch)) {
    return `Refusing to push directly to protected/base branch "${trimmed}".`;
  }
  return null;
}

export function defaultTaskBotBranch(task: Row, input: any, defaultBranch: string): string {
  const adopted = typeof input?.bot_pr?.head?.ref === 'string' && input.bot_pr.head.ref.trim()
    ? input.bot_pr.head.ref.trim()
    : null;
  if (adopted) return adopted;
  const target = input?.target && typeof input.target === 'object' ? input.target : null;
  const issueNumber = target?.type === 'issue' && Number.isSafeInteger(Number(target.number)) && Number(target.number) > 0
    ? Number(target.number)
    : (!target && String(task.kind ?? '').endsWith('.issue') && Number.isSafeInteger(Number(task.object_number)) && Number(task.object_number) > 0
      ? Number(task.object_number)
      : null);
  if (issueNumber != null) {
    const base = String(input?.base_branch || '').trim();
    const def = String(input?.default_branch || defaultBranch || '').trim();
    if (!base || base === def) return `bot/issue-${issueNumber}`;
    const slug = base.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'base';
    return `bot/issue-${issueNumber}-${slug}`;
  }
  return `bot/task-${task.id}`;
}

export async function resolveTaskBotBranch(
  store: Store,
  task: Row,
  input: any,
  requestedBranch: string | undefined,
  defaultBranch: string,
  baseBranch: string,
): Promise<{ ok: true; branch: string; ownerTaskId: string; existingPr: Row | null } | { ok: false; error: string; detail: string }> {
  const repoId = String(task.repository_id);
  const sql = store.pg.sql;
  const [ownedTaskPr] = await sql<Row[]>`SELECT b.* FROM bot_pull_requests b
    LEFT JOIN bot_pr_states s ON s.repository_id=b.repository_id AND s.number=b.number
    WHERE b.repository_id=${repoId} AND b.source_task_id=${String(task.id)} AND coalesce(s.state,'open')='open'
    ORDER BY b.number DESC LIMIT 1`;
  const adoptedPrNumber = Number.isSafeInteger(Number(input?.bot_pr?.number)) && Number(input.bot_pr.number) > 0
    ? Number(input.bot_pr.number)
    : ownedTaskPr ? Number(ownedTaskPr.number) : null;
  const [savedPr] = adoptedPrNumber ? await sql<Row[]>`SELECT b.*,s.state AS pr_state FROM bot_pull_requests b
    LEFT JOIN bot_pr_states s ON s.repository_id=b.repository_id AND s.number=b.number
    WHERE b.repository_id=${repoId} AND b.number=${adoptedPrNumber}` : [];
  const adoptedPrRowRaw = savedPr ?? ownedTaskPr ?? null;
  const adoptedPrRow = adoptedPrRowRaw && String(adoptedPrRowRaw.pr_state || 'open').toLowerCase() === 'closed'
    ? null
    : adoptedPrRowRaw;
  const adoptedBranch = typeof input?.bot_pr?.head?.ref === 'string' && input.bot_pr.head.ref.trim()
    ? input.bot_pr.head.ref.trim()
    : (typeof adoptedPrRow?.branch === 'string' && adoptedPrRow.branch.trim() ? adoptedPrRow.branch.trim() : null);

  const defaultBranchForTask = adoptedBranch || defaultTaskBotBranch(task, input, defaultBranch);
  const branch = requestedBranch !== undefined && requestedBranch.trim()
    ? requestedBranch.trim().replace(/^refs\/heads\//, '')
    : defaultBranchForTask;

  const nameError = validateBotBranchName(branch, defaultBranch, baseBranch);
  if (nameError) {
    return { ok: false, error: 'branch_not_owned', detail: nameError };
  }
  if (adoptedBranch && branch !== adoptedBranch) {
    return {
      ok: false,
      error: 'branch_not_owned',
      detail: `This task is attached to existing bot PR #${adoptedPrNumber} on branch "${adoptedBranch}". Push to "${adoptedBranch}" (or omit branch) instead of "${branch}".`,
    };
  }
  const existingOwner = await botBranchOwner(store, repoId, branch);
  const ownerTaskId = adoptedBranch && existingOwner ? String(existingOwner) : String(task.id);
  if (existingOwner && String(existingOwner) !== String(task.id) && !adoptedBranch) {
    // Allow reclaiming a deterministic per-baseline branch ONLY if no other open bot PR currently holds it.
    const [openOtherPr] = await sql<Row[]>`SELECT b.number,b.source_task_id FROM bot_pull_requests b
      LEFT JOIN bot_pr_states s ON s.repository_id=b.repository_id AND s.number=b.number
      WHERE b.repository_id=${repoId} AND b.branch=${branch} AND b.source_task_id<>${String(task.id)}
        AND coalesce(s.state,'open')='open' LIMIT 1`;
    if (openOtherPr || branch !== defaultBranchForTask) {
      return {
        ok: false,
        error: 'branch_not_owned',
        detail: `Branch "${branch}" is owned by another task (${existingOwner}${openOtherPr ? `, open PR #${openOtherPr.number}` : ''}).`,
      };
    }
  }
  return { ok: true, branch, ownerTaskId, existingPr: adoptedPrRow };
}

export interface DiffRawEntry {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: string;
  path: string;
  oldPath?: string;
}

export function parseRawDiffZ(buffer: Buffer): DiffRawEntry[] {
  const parts = buffer.toString('utf8').split('\0');
  const entries: DiffRawEntry[] = [];
  let i = 0;
  while (i < parts.length) {
    const meta = parts[i++];
    if (!meta || !meta.startsWith(':')) continue;
    const cols = meta.slice(1).split(' ');
    if (cols.length < 5) continue;
    const [oldMode, newMode, oldSha, newSha, status] = cols as [string, string, string, string, string];
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = parts[i++] ?? '';
      const newPath = parts[i++] ?? '';
      if (newPath) entries.push({ oldMode, newMode, oldSha, newSha, status, path: newPath, oldPath });
    } else {
      const filePath = parts[i++] ?? '';
      if (filePath) entries.push({ oldMode, newMode, oldSha, newSha, status, path: filePath });
    }
  }
  return entries;
}

export async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  if (!HEX40.test(ancestor) || !HEX40.test(descendant)) return false;
  const run = await runGit(['merge-base', '--is-ancestor', ancestor, descendant], { cwd });
  return run.code === 0;
}

export async function hasCommit(cwd: string, sha: string | null | undefined): Promise<boolean> {
  if (!sha || !HEX40.test(sha)) return false;
  const run = await runGit(['cat-file', '-e', sha + '^{commit}'], { cwd });
  return run.code === 0;
}

export async function inspectBlobSizes(cwd: string, shas: string[]): Promise<Map<string, number>> {
  const valid = [...new Set(shas.filter(s => HEX40.test(s)))];
  const sizes = new Map<string, number>();
  if (!valid.length) return sizes;
  const run = await runGit(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
    cwd,
    input: valid.join('\n') + '\n',
  });
  if (run.code !== 0) {
    throw new Error(`git cat-file --batch-check failed: ${run.stderr.trim() || 'exit ' + run.code}`);
  }
  for (const line of run.stdout.toString('utf8').split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length === 3 && HEX40.test(parts[0]!) && parts[1] === 'blob') {
      const size = Number(parts[2]);
      if (Number.isSafeInteger(size) && size >= 0) sizes.set(parts[0]!.toLowerCase(), size);
    }
  }
  return sizes;
}

const STREAM_PRIVATE_KEY_PATTERN = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;

export interface ScanPattern { name: string; pattern: RegExp }
export interface BlobScanResult {
  secretHit: boolean;
  privateKeyHit: boolean;
  conflictMarkerHit: boolean;
  patternHits: string[];
}

/**
 * Streams a Git blob through `git cat-file blob` in bounded chunks so large blobs never spike control-plane memory.
 * Maintains an overlap tail of `max(needle.length) - 1` bytes across chunks so secrets straddling chunk boundaries are
 * always detected. Private-key headers, credential-shape patterns and conflict markers are also detected across chunks
 * for every blob (binary and larger-than-`maxTextBytes` included); `maxTextBytes` only bounds the optional full-text
 * collection used for the exact text heuristics.
 */
export async function scanBlobStreaming(
  cwd: string,
  sha: string,
  size: number,
  options: {
    needles: Buffer[];
    maxTextBytes: number;
    checkPrivateKey: boolean;
    checkConflictMarkers: boolean;
    patterns?: ScanPattern[];
  },
): Promise<BlobScanResult> {
  if (!HEX40.test(sha)) throw new Error(`invalid_blob_sha: ${sha}`);
  const overlap = Math.max(0, ...options.needles.map(n => n.length - 1));
  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: cwd,
    LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  };
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'cat-file', 'blob', sha], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let secretHit = false;
    let killedEarly = false;
    let tail = Buffer.alloc(0);
    let prefixChecked = 0;
    let isBinary = false;
    const patterns = options.patterns ?? [];
    const collectText = size <= options.maxTextBytes && (options.checkPrivateKey || options.checkConflictMarkers || patterns.length > 0);
    const textChunks: Buffer[] = [];
    let collectedBytes = 0;
    const patternHits = new Set<string>();
    let patternTail = '';
    let keyTail = '';
    let streamPrivateKeyHit = false;
    let conflictStart = false;
    let conflictSeparator = false;
    let linePrefix = '';
    const inspectLine = (line: string) => {
      const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (normalized.startsWith('<<<<<<< ') || normalized.startsWith('>>>>>>> ')) conflictStart = true;
      if (normalized === '=======') conflictSeparator = true;
    };
    const feedConflictLines = (textChunk: string) => {
      let start = 0;
      for (let index = 0; index < textChunk.length; index++) {
        if (textChunk.charCodeAt(index) !== 10) continue;
        inspectLine(linePrefix + textChunk.slice(start, index));
        linePrefix = '';
        start = index + 1;
      }
      if (start < textChunk.length && linePrefix.length < 256) {
        linePrefix += textChunk.slice(start, start + (256 - linePrefix.length));
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      if (secretHit) return;
      if (prefixChecked < 8192) {
        const probe = chunk.subarray(0, 8192 - prefixChecked);
        if (probe.includes(0)) isBinary = true;
        prefixChecked += probe.length;
      }
      if (options.needles.length) {
        const win = tail.length ? Buffer.concat([tail, chunk]) : chunk;
        for (const needle of options.needles) {
          if (win.includes(needle)) {
            secretHit = true;
            killedEarly = true;
            child.kill('SIGTERM');
            return;
          }
        }
        if (overlap > 0) {
          tail = Buffer.from(win.subarray(Math.max(0, win.length - overlap)));
        }
      }
      const textChunk = (options.checkPrivateKey || options.checkConflictMarkers || patterns.length > 0) ? chunk.toString('latin1') : '';
      if (options.checkPrivateKey && !streamPrivateKeyHit) {
        const keyWin = keyTail + textChunk;
        if (STREAM_PRIVATE_KEY_PATTERN.test(keyWin)) streamPrivateKeyHit = true;
        keyTail = keyWin.slice(-128);
      }
      if (patterns.length) {
        const win = patternTail + textChunk;
        for (const item of patterns) {
          if (!patternHits.has(item.name) && item.pattern.test(win)) patternHits.add(item.name);
        }
        patternTail = win.slice(-4096);
      }
      if (options.checkConflictMarkers) feedConflictLines(textChunk);
      if (collectText && !isBinary) {
        if (collectedBytes + chunk.length <= options.maxTextBytes) {
          textChunks.push(chunk);
          collectedBytes += chunk.length;
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    child.on('error', reject);
    child.on('close', code => {
      if (secretHit) {
        resolve({ secretHit: true, privateKeyHit: false, conflictMarkerHit: false, patternHits: [] });
        return;
      }
      if (code !== 0 && !killedEarly) {
        reject(new Error(`git cat-file blob ${sha} failed: ${stderr.trim() || 'exit ' + code}`));
        return;
      }
      if (options.checkConflictMarkers && linePrefix) inspectLine(linePrefix);
      const streamConflictHit = options.checkConflictMarkers && conflictStart && conflictSeparator;
      const text = collectText && !isBinary ? Buffer.concat(textChunks).toString('utf8') : '';
      const fullPrivateKeyHit = Boolean(options.checkPrivateKey && text) ? STREAM_PRIVATE_KEY_PATTERN.test(text) : false;
      const fullConflictHit = Boolean(options.checkConflictMarkers && text)
        && /^(?:<<<<<<< |>>>>>>> )/m.test(text) && /^=======\r?$/m.test(text);
      for (const item of patterns) {
        if (!patternHits.has(item.name) && text && item.pattern.test(text)) patternHits.add(item.name);
      }
      resolve({
        secretHit: false,
        privateKeyHit: options.checkPrivateKey && (streamPrivateKeyHit || fullPrivateKeyHit),
        conflictMarkerHit: streamConflictHit || fullConflictHit,
        patternHits: patterns.filter(item => patternHits.has(item.name)).map(item => item.name),
      });
    });
  });
}

export async function listTreeFiles(cwd: string, commitSha: string): Promise<Array<{ path: string; mode: string; sha: string; size: number }>> {
  const raw = (await checkedGit(['ls-tree', '-r', '-l', '-z', commitSha], cwd)).toString('utf8');
  const files: Array<{ path: string; mode: string; sha: string; size: number }> = [];
  for (const row of raw.split('\0').filter(Boolean)) {
    const tab = row.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, hash, size] = row.slice(0, tab).trim().split(/\s+/);
    const name = safePath(row.slice(tab + 1));
    if (type === 'commit' && mode === '160000') continue;
    if (type !== 'blob' || !['100644', '100755', '120000'].includes(mode!)) continue;
    files.push({ path: name, mode: mode!, sha: hash!, size: Number(size) || 0 });
  }
  return files;
}

export function makeGitHttpEnv(target: URL, token: string): Record<string, string> {
  return {
    GIT_ALLOW_PROTOCOL: target.protocol.slice(0, -1),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${target.origin}/.extraheader`,
    GIT_CONFIG_VALUE_0: 'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64'),
  };
}
