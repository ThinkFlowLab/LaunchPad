import { copyFile, link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, posix, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { oldSql } from '../db/old-sql.js';
import type { Row, Store } from '../storage/database.js';
import type { Manager } from '../projects/service.js';
import type { GitCache } from '../agent/git-cache.js';
import { GitHub, repositoryTree } from '../github/client.js';
import { githubProxyAccess, storeGithubGateway } from '../github/gateway.js';
import type { Bucket } from '../github/rate-limits.js';
import { Redactor } from '../agent/common.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, randomId, type Json } from '../core/security.js';
import { secretAccess } from '../projects/secret-access.js';
import { sshAccess } from '../projects/ssh-access.js';
import { RUNNER_TRANSFER_CHUNK_BYTES } from '../../runner/command-policy.mjs';
import {
  BOARD_EXTENSION_LIMITS,
  getBoardExtensionRow,
  getBoardExtensionRun,
  projectExtensionRow,
  pruneBoardExtensionRuns,
  type BoardExtensionDraftOverride,
  type BoardExtensionRoutingMode,
  type BoardExtensionRunMode,
  type BoardExtensionRunStatus,
  type BoardExtensionRunView,
  type BoardExtensionRuntime,
  type BoardExtensionTriggerKind,
  type BoardExtensionView,
} from './extensions.js';
import { loadBoardScriptsForRun } from './scripts.js';
import { loadBoardDataForRun } from './data.js';
import {
  ALLOWED_APP_OUTPUT_EXTENSIONS,
  validateBoardRelativePath,
} from './security-scan.js';
import {
  validateAndStageScriptChanges,
  type BoardExtensionScriptChange,
} from './editor-change.js';
import {
  BoardStagingSecurityError,
  runScanBoardDirectoryWorker,
} from './redaction-worker.js';
import { independentBoardOrigin, publishedRepositories } from './state.js';

const READ_GITHUB_PERMISSIONS = {
  contents: 'read',
  issues: 'read',
  pull_requests: 'read',
  actions: 'read',
  checks: 'read',
  metadata: 'read',
};
const EPHEMERAL_GITHUB_SECRET_ENV = '__board_github';
const MAX_SINGLE_EXPORT_BYTES = 29 * 1024 * 1024;
const BLOB_DOWNLOAD_CHUNK_BYTES = 1024 * 1024;
const BUNDLE_PART_RAW_TARGET = 16 * 1024 * 1024;
const BUNDLE_MAGIC = Buffer.from('LPBB1\0', 'ascii');
const MAX_LOG_EXCERPT_CHARS = 32_000;
const MAX_PREVIEW_FILES = 200;

export interface CollectedBoardFileMeta {
  path: string;
  bytes: number;
}

export type { BoardExtensionDraftOverride, BoardExtensionScriptChange };

export interface RunBoardExtensionRequest {
  repositoryId: string;
  slug: string;
  mode: BoardExtensionRunMode;
  triggerKind: BoardExtensionTriggerKind;
  triggerRef?: string | null;
  triggerContext?: Record<string, unknown>;
  draft?: BoardExtensionDraftOverride;
  /** Optional in-memory `$BOARD_SCRIPTS_DIR` overrides (dry_run only; never writes to disk scripts dir). */
  scriptOverrides?: readonly BoardExtensionScriptChange[];
  /** When false (used by read-only change previews), skips inserting/updating `public_board_extension_runs` rows. */
  persistRunRecord?: boolean;
}

export interface PublishExtensionOutputsInput {
  accountId: string;
  repositoryId: string;
  extensionId: string;
  expectedRevision: number;
  fullName: string;
  slug: string;
  appStageDir: string;
  stateStageDir: string;
  redactorValues: readonly string[];
  finishedAt: number;
}

export interface BoardExtensionRunnerDeps {
  store: Store;
  boardDirectory: string;
  manager?: Manager;
  apiUrl: string;
  gitCache?: GitCache;
  now: () => number;
  publishOutputs: (input: PublishExtensionOutputsInput) => Promise<void>;
}

/**
 * Packs a list of regular files into one or more compressed `LPBB1` binary parts (each well under
 * the runner's 30 MiB single-file export limit) so multi-thousand-file transfers finish in a handful of RPCs.
 */
export function packBoardBundleParts(
  files: ReadonlyArray<{ path: string; bytes: Buffer; executable?: boolean }>,
  partRawTarget = BUNDLE_PART_RAW_TARGET,
): Buffer[] {
  if (!files.length) return [];
  const parts: Buffer[] = [];
  let chunks: Buffer[] = [];
  let rawBytes = 0;

  const flush = () => {
    if (!chunks.length) return;
    const raw = Buffer.concat(chunks);
    const gz = gzipSync(raw, { level: 1 });
    if (gz.length < raw.length) {
      parts.push(Buffer.concat([BUNDLE_MAGIC, Buffer.from([1]), gz]));
    } else {
      parts.push(Buffer.concat([BUNDLE_MAGIC, Buffer.from([0]), raw]));
    }
    chunks = [];
    rawBytes = 0;
  };

  for (const file of files) {
    const pathBuf = Buffer.from(file.path, 'utf8');
    const header = Buffer.allocUnsafe(9 + pathBuf.length);
    header[0] = file.executable ? 1 : 0;
    header.writeUInt32BE(pathBuf.length, 1);
    pathBuf.copy(header, 5);
    header.writeUInt32BE(file.bytes.length, 5 + pathBuf.length);
    const entrySize = header.length + file.bytes.length;
    if (chunks.length > 0 && rawBytes + entrySize > partRawTarget) {
      flush();
    }
    chunks.push(header, file.bytes);
    rawBytes += entrySize;
  }
  flush();
  return parts;
}

/**
 * Unpacks one `LPBB1` bundle part into a destination directory with strict decompression bounds,
 * POSIX path validation, duplicate-path rejection, and optional extension allowlist checks.
 */
export async function unpackBoardBundlePartToDir(
  partBytes: Buffer,
  targetDir: string,
  options: {
    forbidHidden: boolean;
    allowedExtensions?: ReadonlySet<string>;
    maxDecompressedBytes: number;
    maxRemainingFiles: number;
    maxRemainingBytes: number;
    maxSingleFileBytes: number;
    seenLower: Set<string>;
    fileMetas: CollectedBoardFileMeta[];
  },
): Promise<{ addedFiles: number; addedBytes: number }> {
  if (partBytes.length < 7 || !partBytes.subarray(0, 6).equals(BUNDLE_MAGIC)) {
    throw Object.assign(new Error('board_output_bundle_invalid'), { runnerCode: 'board_output_export_invalid' });
  }
  const compressionFlag = partBytes[6];
  let payload: Buffer;
  if (compressionFlag === 0) {
    payload = partBytes.subarray(7);
    if (payload.length > options.maxDecompressedBytes) {
      throw Object.assign(new Error('board_output_size_limit_exceeded'), { runnerCode: 'board_output_size_limit_exceeded' });
    }
  } else if (compressionFlag === 1) {
    try {
      payload = gunzipSync(partBytes.subarray(7), { maxOutputLength: options.maxDecompressedBytes });
    } catch {
      throw Object.assign(new Error('board_output_bundle_corrupt_or_oversized'), { runnerCode: 'board_output_size_limit_exceeded' });
    }
  } else {
    throw Object.assign(new Error('board_output_bundle_invalid'), { runnerCode: 'board_output_export_invalid' });
  }

  let offset = 0;
  let addedFiles = 0;
  let addedBytes = 0;
  while (offset < payload.length) {
    if (offset + 9 > payload.length) {
      throw Object.assign(new Error('board_output_bundle_truncated'), { runnerCode: 'board_output_export_truncated' });
    }
    const pathLen = payload.readUInt32BE(offset + 1);
    offset += 5;
    if (pathLen < 1 || pathLen > 1024 || offset + pathLen + 4 > payload.length) {
      throw Object.assign(new Error('board_output_bundle_invalid'), { runnerCode: 'board_output_export_invalid' });
    }
    const rawPath = payload.subarray(offset, offset + pathLen).toString('utf8');
    offset += pathLen;
    const dataLen = payload.readUInt32BE(offset);
    offset += 4;
    if (offset + dataLen > payload.length) {
      throw Object.assign(new Error('board_output_bundle_truncated'), { runnerCode: 'board_output_export_truncated' });
    }
    const fileBytes = payload.subarray(offset, offset + dataLen);
    offset += dataLen;

    const checked = validateBoardRelativePath(rawPath, { forbidHidden: options.forbidHidden });
    if (!checked.ok) {
      throw Object.assign(new Error(checked.reason), { runnerCode: checked.code });
    }
    const lower = checked.path.toLowerCase();
    if (options.seenLower.has(lower)) {
      throw Object.assign(new Error(`Duplicate path ${checked.path}`), { runnerCode: 'board_output_duplicate_path' });
    }
    options.seenLower.add(lower);

    if (options.allowedExtensions && !options.allowedExtensions.has(extname(checked.path).toLowerCase())) {
      throw Object.assign(
        new Error(`Unsupported static site file type for ${checked.path} (sourcemaps, archives, and unknown binaries are not allowed).`),
        { runnerCode: 'board_output_unsupported_file_type' },
      );
    }
    if (fileBytes.length > options.maxSingleFileBytes) {
      throw Object.assign(new Error(`File ${checked.path} exceeds single-file size limit.`), { runnerCode: 'board_output_file_too_large' });
    }
    addedFiles++;
    if (addedFiles > options.maxRemainingFiles) {
      throw Object.assign(new Error('Output file count limit exceeded.'), { runnerCode: 'board_output_file_limit_exceeded' });
    }
    addedBytes += fileBytes.length;
    if (addedBytes > options.maxRemainingBytes) {
      throw Object.assign(new Error('Total output size limit exceeded.'), { runnerCode: 'board_output_size_limit_exceeded' });
    }

    const dst = join(targetDir, ...checked.path.split('/'));
    await mkdir(dirname(dst), { recursive: true });
    await writeFile(dst, fileBytes, { mode: 0o600 });
    options.fileMetas.push({ path: checked.path, bytes: fileBytes.length });
  }
  return { addedFiles, addedBytes };
}

/**
 * Self-contained Node ESM wrapper executed inside the project computer (`node ../context/_runner/run.mjs`).
 * - Unpacks read-only `$BOARD_SCRIPTS_DIR` and `$BOARD_PREV_DIR` plus writable `$BOARD_STATE_DIR`
 * - Creates persistent `$BOARD_CACHE_DIR` inside the container volume (`/workspace/.board-build-cache/<repo_id>`)
 * - Injects all standard `BOARD_*` environment variables (including `BOARD_BASE_PATH`) and optional in-memory `GITHUB_TOKEN`
 * - Runs `config.command` with `cwd = $BOARD_REPO_DIR` (trusted default branch checkout)
 * - Validates output directory (`config.output_dir` inside `$BOARD_REPO_DIR` or `$BOARD_OUT_DIR`), checks `index.html` and
 *   static asset allowlist, and packs outputs & state into compressed `LPBB1` parts for fast control-plane retrieval.
 */
const CONTAINER_WRAPPER_SCRIPT = `
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { dirname, extname, join, posix, resolve, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

const MAGIC = Buffer.from('LPBB1\\0', 'ascii');
const PART_RAW_TARGET = 16 * 1024 * 1024;

const runnerDir = dirname(new URL(import.meta.url).pathname);
const contextDir = resolve(runnerDir, '..');
const workspaceDir = resolve(contextDir, '..');
const tasksDir = resolve(workspaceDir, '..');
const volumeRoot = resolve(tasksDir, '..');
const scriptsDir = join(contextDir, 'scripts');
const dataDir = join(contextDir, 'data');
const prevDir = join(contextDir, 'prev');
const stateDir = join(contextDir, 'state');
const outDir = join(contextDir, 'out');
const repoDir = join(workspaceDir, 'repo');
const triggerFile = join(contextDir, 'trigger.json');
const config = JSON.parse(await readFile(join(runnerDir, 'config.json'), 'utf8'));
const cacheDir = join(volumeRoot, '.board-build-cache', String(config.repository_id || 'default').replace(/[^A-Za-z0-9._-]/g, '_'));
const allowedExts = new Set(config.allowed_extensions || []);

function runnerFail(code, detail) {
  process.stderr.write('__BOARD_RUNNER_ERROR__:' + code + ':' + String(detail || '').replace(/[\\r\\n]+/g, ' ').slice(0, 400) + '\\n');
  process.exit(97);
}

async function unpackSeedParts(partNames, targetDir, trackExecutables) {
  const executables = [];
  for (const name of partNames || []) {
    const raw = await readFile(join(runnerDir, name));
    if (raw.length < 7 || !raw.subarray(0, 6).equals(MAGIC)) {
      runnerFail('board_seed_invalid', name);
    }
    const payload = raw[6] === 1 ? gunzipSync(raw.subarray(7)) : raw.subarray(7);
    let offset = 0;
    while (offset < payload.length) {
      const flags = payload[offset];
      const pathLen = payload.readUInt32BE(offset + 1);
      offset += 5;
      const rel = payload.subarray(offset, offset + pathLen).toString('utf8');
      offset += pathLen;
      const dataLen = payload.readUInt32BE(offset);
      offset += 4;
      const data = payload.subarray(offset, offset + dataLen);
      offset += dataLen;
      const segs = rel.split('/');
      if (!rel || rel.startsWith('/') || rel.includes('\\\\') || segs.some(s => !s || s === '.' || s === '..')) {
        runnerFail('board_seed_invalid_path', rel);
      }
      const dst = join(targetDir, ...segs);
      await mkdir(dirname(dst), { recursive: true });
      await writeFile(dst, data, { mode: (flags & 1) ? 0o755 : 0o600 });
      if (trackExecutables && (flags & 1)) executables.push(rel);
    }
  }
  return executables;
}

async function packDirParts(rootDir, files, partPrefix) {
  const parts = [];
  let chunks = [];
  let rawBytes = 0;
  let count = 0;
  let idx = 0;

  const flush = async () => {
    if (!chunks.length) return;
    const raw = Buffer.concat(chunks);
    const gz = gzipSync(raw, { level: 1 });
    const packed = gz.length < raw.length
      ? Buffer.concat([MAGIC, Buffer.from([1]), gz])
      : Buffer.concat([MAGIC, Buffer.from([0]), raw]);
    const fileName = partPrefix + '-' + idx + '.bin';
    idx++;
    await writeFile(join(runnerDir, fileName), packed, { mode: 0o600 });
    parts.push({ file: fileName, size: packed.length, raw_bytes: raw.length, count });
    chunks = [];
    rawBytes = 0;
    count = 0;
  };

  for (const item of files) {
    const data = await readFile(join(rootDir, ...item.path.split('/')));
    const pathBuf = Buffer.from(item.path, 'utf8');
    const header = Buffer.allocUnsafe(9 + pathBuf.length);
    header[0] = 0;
    header.writeUInt32BE(pathBuf.length, 1);
    pathBuf.copy(header, 5);
    header.writeUInt32BE(data.length, 5 + pathBuf.length);
    const entrySize = header.length + data.length;
    if (chunks.length > 0 && rawBytes + entrySize > PART_RAW_TARGET) {
      await flush();
    }
    chunks.push(header, data);
    rawBytes += entrySize;
    count++;
  }
  await flush();
  return parts;
}

function resolveSecretTransport() {
  const local = process.env.BOT_LOCAL_EXECUTION === 'true';
  const defaultSock = '/run/bot-runner/secret-agent.sock';
  if (!local) {
    const sock = process.env.BOT_SECRET_BROKER === '1' && typeof process.env.BOT_SECRET_SOCK === 'string' && process.env.BOT_SECRET_SOCK.startsWith('/run/bot-runner/')
      ? process.env.BOT_SECRET_SOCK
      : defaultSock;
    return { kind: 'broker', socketPath: sock, local };
  }
  if (process.env.BOT_SECRET_BROKER === '1' && typeof process.env.BOT_SECRET_SOCK === 'string' && process.env.BOT_SECRET_SOCK.startsWith('/')) {
    return { kind: 'broker', socketPath: process.env.BOT_SECRET_SOCK, local };
  }
  if (existsSync(defaultSock)) {
    return { kind: 'broker', socketPath: defaultSock, local };
  }
  const gwUrl = process.env.BOT_SECRET_GATEWAY_URL;
  const grant = process.env.BOT_SECRET_GRANT;
  if (typeof gwUrl === 'string' && typeof grant === 'string') {
    const parsed = new URL(gwUrl);
    if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]' || parsed.hostname === '::1') && parsed.port) {
      return { kind: 'loopback', host: parsed.hostname.replace(/^\\[|\\]$/g, ''), port: Number(parsed.port), grant, local };
    }
  }
  return { kind: 'broker', socketPath: defaultSock, local };
}

async function fetchEphemeralGithubProxyGrant(transport) {
  const body = Buffer.from(JSON.stringify({ environment: '__board_github', variable: 'GITHUB_PROXY_GRANT' }), 'utf8');
  const headers = {
    'content-type': 'application/json',
    'content-length': body.length,
    ...(transport.kind === 'loopback' ? { authorization: 'Bearer ' + transport.grant } : {}),
  };
  const opts = transport.kind === 'broker'
    ? { socketPath: transport.socketPath, path: '/v1/secrets/get', method: 'POST', headers, timeout: 15000 }
    : { host: transport.host, port: transport.port, path: '/v1/secrets/get', method: 'POST', headers, timeout: 15000 };
  const res = await new Promise(resolvePromise => {
    const req = httpRequest(opts, r => {
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolvePromise({ ok: r.statusCode === 200 && parsed?.ok === true, data: parsed });
        } catch {
          resolvePromise({ ok: false });
        }
      });
      r.on('error', () => resolvePromise({ ok: false }));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolvePromise({ ok: false }));
    req.end(body);
  });
  if (!res.ok || typeof res.data?.value !== 'string') {
    runnerFail('board_github_token_unavailable', res.data?.error || 'secret_broker_unavailable');
  }
  return res.data.value;
}

async function startLocalGithubBridge(proxyGrant, transport) {
  const localToken = 'ghpx_' + randomBytes(24).toString('base64url');
  const expectedDigest = createHash('sha256').update(localToken).digest();
  const modelGatewaySock = '/run/model-gateway/gateway.sock';
  const upstreamTarget = !transport.local && existsSync(modelGatewaySock)
    ? { socketPath: modelGatewaySock }
    : transport.kind === 'loopback'
      ? { host: transport.host, port: transport.port }
      : { socketPath: transport.socketPath };

  let bridgeUrl = '';
  const server = createHttpServer((req, res) => {
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    const presented = /^bearer\\s+/i.test(authHeader)
      ? authHeader.replace(/^bearer\\s+/i, '').trim()
      : /^token\\s+/i.test(authHeader)
        ? authHeader.replace(/^token\\s+/i, '').trim()
        : '';
    const digestBuf = presented ? createHash('sha256').update(presented).digest() : null;
    if (!digestBuf || !timingSafeEqual(digestBuf, expectedDigest)) {
      req.resume();
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'github_proxy_unauthorized', message: 'Invalid GitHub proxy token.' }));
      return;
    }

    const chunks = [];
    let size = 0;
    let overflow = false;
    req.on('data', chunk => {
      if (overflow) return;
      size += chunk.length;
      if (size > 1024 * 1024) {
        overflow = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'invalid_request' }));
      }
    });
    req.on('end', () => {
      if (overflow) {
        res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'payload_too_large' }));
        return;
      }
      const bodyBuf = chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
      const rawPath = req.url && req.url.startsWith('/') ? req.url : '/' + (req.url || '');
      const headers = {
        authorization: 'Bearer ' + proxyGrant,
        'x-bot-github-proxy-origin': bridgeUrl,
      };
      if (typeof req.headers.accept === 'string') headers.accept = req.headers.accept;
      if (typeof req.headers['content-type'] === 'string') headers['content-type'] = req.headers['content-type'];
      if (typeof req.headers['if-none-match'] === 'string') headers['if-none-match'] = req.headers['if-none-match'];
      if (typeof req.headers['if-modified-since'] === 'string') headers['if-modified-since'] = req.headers['if-modified-since'];
      if (bodyBuf.length > 0) headers['content-length'] = bodyBuf.length;

      const upstream = httpRequest({
        ...upstreamTarget,
        path: '/v1/github' + rawPath,
        method: (req.method || 'GET').toUpperCase(),
        headers,
        timeout: 65000,
      }, upRes => {
        const outHeaders = { ...upRes.headers };
        delete outHeaders['transfer-encoding'];
        delete outHeaders.connection;
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(upRes.statusCode || 502, outHeaders);
        }
        upRes.pipe(res);
      });
      upstream.on('timeout', () => upstream.destroy());
      upstream.on('error', () => {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'github_proxy_unavailable', message: 'Control-plane GitHub gateway unavailable.' }));
        } else if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      });
      if (bodyBuf.length > 0) upstream.end(bodyBuf);
      else upstream.end();
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const addr = server.address();
  bridgeUrl = 'http://127.0.0.1:' + addr.port;
  return {
    url: bridgeUrl,
    token: localToken,
    close: () => new Promise(resolveClose => {
      server.closeAllConnections?.();
      server.close(() => resolveClose());
    }),
  };
}

async function setReadOnly(dir, executableSet = new Set(), prefix = '') {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
    const info = await lstat(full).catch(() => null);
    if (!info || info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await setReadOnly(full, executableSet, rel);
      await chmod(full, 0o555).catch(() => {});
    } else if (info.isFile()) {
      await chmod(full, executableSet.has(rel) ? 0o555 : 0o444).catch(() => {});
    }
  }
  await chmod(dir, 0o555).catch(() => {});
}

async function restoreWritable(dir) {
  await chmod(dir, 0o700).catch(() => {});
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const info = await lstat(full).catch(() => null);
    if (!info || info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await restoreWritable(full);
    } else if (info.isFile()) {
      await chmod(full, 0o600).catch(() => {});
    }
  }
}

async function scanTree(rootDir, limits, forbidHidden, checkAllowedExt) {
  const files = [];
  let totalBytes = 0;
  async function walk(dir, prefix) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch (err) {
      if (err?.code === 'ENOENT') return;
      throw err;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (forbidHidden && entry.name.startsWith('.')) {
        runnerFail('board_output_forbidden_path', prefix ? posix.join(prefix, entry.name) : entry.name);
      }
      const full = join(dir, entry.name);
      const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
      const info = await lstat(full);
      if (info.isSymbolicLink()) {
        runnerFail('board_output_symlink_forbidden', rel);
      }
      if (info.isDirectory()) {
        await walk(full, rel);
      } else if (info.isFile()) {
        if (checkAllowedExt && !allowedExts.has(extname(rel).toLowerCase())) {
          runnerFail('board_output_unsupported_file_type', rel);
        }
        if (info.size > limits.maxSingleFileBytes) {
          runnerFail('board_output_file_too_large', rel);
        }
        files.push({ path: rel, size: info.size });
        if (files.length > limits.maxFiles) {
          runnerFail('board_output_file_limit_exceeded', String(limits.maxFiles));
        }
        totalBytes += info.size;
        if (totalBytes > limits.maxBytes) {
          runnerFail('board_output_size_limit_exceeded', String(limits.maxBytes));
        }
      }
    }
  }
  await walk(rootDir, '');
  return { files, totalBytes };
}

await mkdir(scriptsDir, { recursive: true });
await mkdir(dataDir, { recursive: true });
await mkdir(prevDir, { recursive: true });
await mkdir(stateDir, { recursive: true });
await mkdir(outDir, { recursive: true });
await mkdir(repoDir, { recursive: true });
await mkdir(cacheDir, { recursive: true, mode: 0o700 });

const scriptExecutables = await unpackSeedParts(config.script_parts, scriptsDir, true);
await unpackSeedParts(config.data_parts, dataDir, false);
await unpackSeedParts(config.prev_parts, prevDir, false);
await unpackSeedParts(config.state_parts, stateDir, false);

await setReadOnly(scriptsDir, new Set(scriptExecutables));
await setReadOnly(dataDir);
await setReadOnly(prevDir);

const triggerJson = await readFile(triggerFile, 'utf8');
const childEnv = {
  ...process.env,
  BOARD_REPO: config.repo,
  BOARD_EXT_SLUG: config.slug,
  BOARD_RUN_MODE: config.mode,
  BOARD_TRIGGER_JSON: triggerJson,
  BOARD_TRIGGER_FILE: triggerFile,
  BOARD_REPO_DIR: repoDir,
  BOARD_SCRIPTS_DIR: scriptsDir,
  BOARD_DATA_DIR: dataDir,
  BOARD_PREV_DIR: prevDir,
  BOARD_STATE_DIR: stateDir,
  BOARD_OUT_DIR: outDir,
  BOARD_BASE_PATH: config.base_path,
  BOARD_CACHE_DIR: cacheDir,
};
let githubBridge = null;
if (config.has_github_proxy) {
  const secretTransport = resolveSecretTransport();
  const proxyGrant = await fetchEphemeralGithubProxyGrant(secretTransport);
  githubBridge = await startLocalGithubBridge(proxyGrant, secretTransport);
  childEnv.BOT_GITHUB_API_URL = githubBridge.url;
  childEnv.GITHUB_API_URL = githubBridge.url;
  childEnv.GITHUB_TOKEN = githubBridge.token;
  childEnv.GH_TOKEN = githubBridge.token;
}

let exitResult;
try {
  const child = spawn('/bin/sh', ['-c', config.command], {
    cwd: repoDir,
    stdio: 'inherit',
    env: childEnv,
  });
  const forward = sig => { try { child.kill(sig); } catch {} };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));

  exitResult = await new Promise(resolvePromise => {
    child.on('error', err => resolvePromise({ code: 126, detail: err.message }));
    child.on('exit', (code, signal) => resolvePromise({ code: signal ? 128 : (code ?? 0), signal }));
  });
} finally {
  if (githubBridge) await githubBridge.close().catch(() => {});
}

await restoreWritable(prevDir);
await restoreWritable(dataDir);
await restoreWritable(scriptsDir);

if (exitResult.code !== 0) {
  if (exitResult.detail) process.stderr.write('board-runner: ' + exitResult.detail + '\\n');
  process.exit(exitResult.code);
}

let collectDir = outDir;
if (typeof config.output_dir === 'string' && config.output_dir) {
  const candidate = resolve(repoDir, ...config.output_dir.split('/'));
  let info;
  try { info = await lstat(candidate); } catch {
    runnerFail('board_output_dir_invalid', 'Configured output_dir does not exist: ' + config.output_dir);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    runnerFail('board_output_dir_invalid', 'Configured output_dir must be a regular directory: ' + config.output_dir);
  }
  const realRepo = await realpath(repoDir);
  const realCand = await realpath(candidate);
  if (!realCand.startsWith(realRepo + sep)) {
    runnerFail('board_output_dir_invalid', 'Configured output_dir escapes repository root: ' + config.output_dir);
  }
  collectDir = realCand;
}

const outScan = await scanTree(collectDir, {
  maxBytes: config.max_output_bytes,
  maxFiles: config.max_output_files,
  maxSingleFileBytes: config.max_single_file_bytes,
}, true, true);

if (!outScan.files.some(f => f.path === 'index.html')) {
  runnerFail('board_output_index_missing', 'Static site output must contain index.html at root.');
}

const outParts = await packDirParts(collectDir, outScan.files, 'out-part');

const stateScan = config.mode === 'publish'
  ? await scanTree(stateDir, {
      maxBytes: config.max_state_bytes,
      maxFiles: config.max_state_files,
      maxSingleFileBytes: config.max_single_file_bytes,
    }, false, false)
  : { files: [], totalBytes: 0 };

const stateParts = config.mode === 'publish'
  ? await packDirParts(stateDir, stateScan.files, 'state-part')
  : [];

await writeFile(join(runnerDir, 'manifest.json'), JSON.stringify({
  format: 'lpbb1',
  out: outScan.files,
  out_bytes: outScan.totalBytes,
  out_parts: outParts,
  state: stateScan.files,
  state_bytes: stateScan.totalBytes,
  state_parts: stateParts,
}), { mode: 0o600 });
`.trimStart();

function clipLogExcerpt(raw: string, redactor: Redactor): string {
  const cleaned = redactor.text(raw || '');
  if (cleaned.length <= MAX_LOG_EXCERPT_CHARS) return cleaned;
  const half = Math.floor((MAX_LOG_EXCERPT_CHARS - 80) / 2);
  return `${cleaned.slice(0, half)}\n[... ${cleaned.length - half * 2} chars omitted ...]\n${cleaned.slice(-half)}`;
}

function parseRunnerErrorMarker(output: string): { code: string; detail: string } | null {
  const lines = output.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /^__BOARD_RUNNER_ERROR__:([a-z0-9_]+):(.*)$/.exec(lines[i]!.trim());
    if (match) return { code: match[1]!, detail: match[2]!.trim() };
  }
  return null;
}

async function readLocalTreeFiles(
  rootDir: string,
  limits: { maxBytes: number; maxFiles: number },
): Promise<Array<{ path: string; bytes: Buffer }>> {
  const out: Array<{ path: string; bytes: Buffer }> = [];
  let totalBytes = 0;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (err) { if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return; throw err; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
      const info = await lstat(full).catch(() => null);
      if (!info || info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        await walk(full, rel);
      } else if (info.isFile()) {
        if (out.length >= limits.maxFiles) return;
        if (totalBytes + info.size > limits.maxBytes) continue;
        const bytes = await readFile(full);
        totalBytes += bytes.length;
        out.push({ path: rel, bytes });
      }
    }
  };
  await walk(rootDir, '');
  return out;
}

async function execRunner(
  manager: Manager,
  repositoryId: string,
  generation: number,
  request: Json,
  options: { timeoutMs?: number; ssh?: Json; secrets?: Json } = {},
): Promise<any> {
  const payload: Json = {
    operation_id: randomId(),
    generation,
    request,
    ...(options.ssh ? { ssh: options.ssh } : {}),
    ...(options.secrets ? { secrets: options.secrets } : {}),
  };
  const response = await manager.call('POST', `/v1/projects/${repositoryId}/execute`, payload, options.timeoutMs ?? 90_000);
  if (!response?.ok) {
    const code = typeof response?.error === 'string' ? response.error : 'runner_operation_failed';
    const detail = typeof response?.detail === 'string' ? response.detail : '';
    const err = new Error(detail ? `${code}: ${detail}` : code);
    (err as any).runnerCode = code;
    throw err;
  }
  return response.result;
}

async function uploadContextFile(
  manager: Manager,
  repositoryId: string,
  generation: number,
  workspaceId: string,
  relPath: string,
  bytes: Buffer,
): Promise<void> {
  for (let offset = 0; offset < bytes.length || offset === 0; offset += RUNNER_TRANSFER_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, offset + RUNNER_TRANSFER_CHUNK_BYTES);
    await execRunner(manager, repositoryId, generation, {
      type: 'workspace_context',
      workspace_id: workspaceId,
      path: relPath,
      base64: slice.toString('base64'),
      offset,
    });
    if (bytes.length === 0) break;
  }
}

async function uploadSeedBundle(
  manager: Manager,
  repositoryId: string,
  generation: number,
  workspaceId: string,
  prefix: string,
  files: ReadonlyArray<{ path: string; bytes: Buffer; executable?: boolean }>,
): Promise<string[]> {
  const parts = packBoardBundleParts(files);
  const names: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const name = `${prefix}-${i}.bin`;
    await uploadContextFile(manager, repositoryId, generation, workspaceId, `_runner/${name}`, parts[i]!);
    names.push(name);
  }
  return names;
}

async function downloadExportedFile(
  manager: Manager,
  repositoryId: string,
  generation: number,
  workspaceId: string,
  relPath: string,
  expectedMaxBytes: number,
): Promise<Buffer> {
  const exported = await execRunner(manager, repositoryId, generation, {
    type: 'workspace_export',
    workspace_id: workspaceId,
    path: relPath,
  });
  const sha = String(exported?.sha || '');
  const size = Number(exported?.size ?? 0);
  if (!/^[a-f0-9]{40}$/.test(sha) || !Number.isSafeInteger(size) || size < 1 || size > expectedMaxBytes) {
    throw Object.assign(new Error('board_output_export_invalid'), { runnerCode: 'board_output_export_invalid' });
  }
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < size) {
    const part = await execRunner(manager, repositoryId, generation, {
      type: 'workspace_blob',
      workspace_id: workspaceId,
      sha,
      offset,
      limit: Math.min(BLOB_DOWNLOAD_CHUNK_BYTES, size - offset),
    });
    const chunk = Buffer.from(String(part?.base64 || ''), 'base64');
    if (!chunk.length) break;
    chunks.push(chunk);
    offset += chunk.length;
    if (offset > expectedMaxBytes) {
      throw Object.assign(new Error('board_output_size_limit_exceeded'), { runnerCode: 'board_output_size_limit_exceeded' });
    }
  }
  const full = Buffer.concat(chunks);
  if (full.length !== size) {
    throw Object.assign(new Error('board_output_export_truncated'), { runnerCode: 'board_output_export_truncated' });
  }
  return full;
}

async function prepareDefaultBranchCheckout(
  deps: BoardExtensionRunnerDeps,
  manager: Manager,
  repositoryId: string,
  generation: number,
  workspaceId: string,
  github: GitHub,
  redactor: Redactor,
): Promise<{ defaultBranch: string; commitSha: string }> {
  let meta: any;
  let defaultBranch = 'main';
  let commitSha = '';
  try {
    meta = await github.request('GET', github.path(''));
    defaultBranch = typeof meta?.default_branch === 'string' && meta.default_branch.trim() ? meta.default_branch.trim() : 'main';
    const encodedBranch = defaultBranch.split('/').map(encodeURIComponent).join('/');
    const refData = await github.request('GET', github.path(`/git/ref/heads/${encodedBranch}`));
    commitSha = String(refData?.object?.sha || '');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw Object.assign(new Error(`Failed to resolve default branch HEAD: ${msg}`), { runnerCode: 'board_repo_checkout_failed' });
  }
  if (!/^[a-f0-9]{40}$/.test(commitSha)) {
    throw Object.assign(new Error('default_branch_commit_not_found'), { runnerCode: 'board_repo_checkout_failed' });
  }

  // Fast path: reuse GitCache mirror + computer git store if available.
  if (deps.gitCache && github.token) {
    try {
      const cloneUrl = typeof meta?.clone_url === 'string' && meta.clone_url.trim()
        ? meta.clone_url.trim()
        : `https://github.com/${String(meta?.full_name || '')}.git`;
      const mirror = await deps.gitCache.open(repositoryId, {
        url: cloneUrl,
        token: github.token,
        commits: [commitSha],
        refs: [`refs/heads/${defaultBranch}`],
      });
      const listing = mirror.has(commitSha) ? await mirror.listing(commitSha) : null;
      if (listing) {
        const leaked = await mirror.secrets(commitSha, redactor.values);
        if (leaked.length) {
          throw Object.assign(new Error('credential_in_repository'), { runnerCode: 'credential_in_repository' });
        }
        const have = await execRunner(manager, repositoryId, generation, { type: 'git_have', workspace_id: workspaceId });
        const haveCommits: string[] = Array.isArray(have?.commits) ? have.commits : [];
        if (!haveCommits.includes(commitSha)) {
          const pack = await mirror.pack([commitSha], haveCommits);
          const packId = randomId();
          const handle = await open(pack.file, 'r');
          try {
            const buf = Buffer.alloc(RUNNER_TRANSFER_CHUNK_BYTES);
            for (let offset = 0; offset < pack.size; offset += RUNNER_TRANSFER_CHUNK_BYTES) {
              const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
              await execRunner(manager, repositoryId, generation, {
                type: 'git_pack',
                workspace_id: workspaceId,
                pack_id: packId,
                base64: buf.subarray(0, bytesRead).toString('base64'),
                offset,
              });
            }
          } finally {
            await handle.close();
            await rm(pack.file, { force: true }).catch(() => {});
          }
          await execRunner(manager, repositoryId, generation, {
            type: 'git_import',
            workspace_id: workspaceId,
            pack_id: packId,
            commits: [commitSha],
          });
        }
        await execRunner(manager, repositoryId, generation, {
          type: 'workspace_checkout',
          workspace_id: workspaceId,
          sha: commitSha,
          tree_sha: listing.tree_sha,
        }, { timeoutMs: 0 });
        return { defaultBranch, commitSha };
      }
    } catch (err) {
      if ((err as any)?.runnerCode === 'credential_in_repository') throw err;
      // Fall through to GitHub API snapshot copy when mirror checkout is unavailable.
    }
  }

  // Fallback path: copy default-branch tree files directly from GitHub API into workspace repo/.
  let tree: any;
  try {
    const commit = await github.request('GET', github.path(`/git/commits/${commitSha}`));
    tree = await repositoryTree(github, String(commit.tree.sha));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw Object.assign(new Error(`Failed to fetch default branch tree: ${msg}`), { runnerCode: 'board_repo_checkout_failed' });
  }
  await execRunner(manager, repositoryId, generation, {
    type: 'workspace_init',
    workspace_id: workspaceId,
  });
  for (const file of tree.tree.filter((entry: any) => entry.type === 'blob' && ['100644', '100755'].includes(entry.mode))) {
    const blob = await github.snapshotBlob(file.sha);
    if (blob.skipped || blob.encoding !== 'base64') continue;
    const data = Buffer.from(blob.content, 'base64');
    if (redactor.contains(data)) {
      throw Object.assign(new Error('credential_in_repository'), { runnerCode: 'credential_in_repository' });
    }
    for (let offset = 0; offset < data.length || offset === 0; offset += RUNNER_TRANSFER_CHUNK_BYTES) {
      await execRunner(manager, repositoryId, generation, {
        type: 'workspace_write',
        workspace_id: workspaceId,
        path: file.path,
        base64: data.subarray(offset, offset + RUNNER_TRANSFER_CHUNK_BYTES).toString('base64'),
        offset,
        final: offset + RUNNER_TRANSFER_CHUNK_BYTES >= data.length,
        mode: file.mode,
        snapshot: true,
        sha: file.sha,
      });
      if (data.length === 0) break;
    }
  }
  return { defaultBranch, commitSha };
}

const linkFallbackCodes = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'ENOSYS', 'EMLINK']);

async function linkOrCopyFile(source: string, target: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  try {
    await link(source, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code && linkFallbackCodes.has(code)) await copyFile(source, target);
    else throw error;
  }
}

export async function copyDirectoryTree(sourceDir: string, targetDir: string): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (err) { if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return; throw err; }
    for (const entry of entries) {
      const src = join(dir, entry.name);
      const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
      const dst = join(targetDir, ...rel.split('/'));
      if (entry.isDirectory()) {
        await mkdir(dst, { recursive: true });
        await walk(src, rel);
      } else if (entry.isFile()) {
        await linkOrCopyFile(src, dst);
      }
    }
  };
  await walk(sourceDir, '');
}

export async function replaceDirectoryFromStage(targetDir: string, sourceStageDir: string): Promise<void> {
  const parent = dirname(targetDir);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, '.ext-stage-'));
  const backup = `${targetDir}.old.${process.pid}.${Math.random().toString(16).slice(2, 10)}`;
  let movedOld = false;
  try {
    await copyDirectoryTree(sourceStageDir, staging);
    try {
      await rename(targetDir, backup);
      movedOld = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    await rename(staging, targetDir);
    if (movedOld) await rm(backup, { recursive: true, force: true }).catch(() => {});
  } catch (err) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    if (movedOld) await rename(backup, targetDir).catch(() => {});
    throw err;
  }
}

async function resolveRepositoryAndAccount(store: Store, repositoryId: string): Promise<{ accountId: string; repoRow: Row; fullName: string }> {
  const published = (await publishedRepositories(store, repositoryId)).find(row => String(row.repository_id) === repositoryId);
  if (published) {
    return {
      accountId: String(published.account_id),
      repoRow: { ...published, id: published.repository_id },
      fullName: String(published.full_name),
    };
  }
  const repo = await oldSql(store.pg).get('SELECT * FROM repositories WHERE id=?', repositoryId) as Row | undefined;
  if (repo) {
    return {
      accountId: String(repo.account_id),
      repoRow: repo,
      fullName: String(repo.full_name),
    };
  }
  const installed = await oldSql(store.pg).get(
    'SELECT * FROM installed_repositories WHERE repository_id=? ORDER BY installed DESC, synced_at DESC LIMIT 1',
    repositoryId,
  ) as Row | undefined;
  if (installed) {
    return {
      accountId: String(installed.account_id),
      repoRow: { ...installed, id: installed.repository_id },
      fullName: String(installed.full_name),
    };
  }
  return fail(404, 'repository_not_found');
}

function buildDryRunPreview(
  routingMode: BoardExtensionRoutingMode,
  outputDir: string | null,
  hasIndependentOrigin: boolean,
  fileMetas: readonly CollectedBoardFileMeta[],
  totalBytes: number,
  commitSha: string | null,
  previewRunId: string | null = null,
): Json {
  return {
    routing_mode: routingMode,
    output_dir: outputDir,
    independent_origin: hasIndependentOrigin,
    has_index_html: fileMetas.some(f => f.path === 'index.html'),
    ...(commitSha ? { commit_sha: commitSha } : {}),
    ...(previewRunId ? { preview_run_id: previewRunId, has_preview_artifact: true } : {}),
    total_files: fileMetas.length,
    total_bytes: totalBytes,
    truncated: fileMetas.length > MAX_PREVIEW_FILES,
    files: fileMetas.slice(0, MAX_PREVIEW_FILES).map(f => ({ path: f.path, bytes: f.bytes })),
  };
}

/**
 * Atomically persists a verified dry-run static-site artifact under `<boardRoot>/state/preview-apps/<slug>/<runId>/`
 * and removes older preview runs for the same slug so disk usage stays bounded without touching `active_path`,
 * `state/published-apps`, or `state/extensions`.
 */
async function saveDryRunPreviewArtifact(
  boardRoot: string,
  slug: string,
  runId: string,
  outStageDir: string,
): Promise<void> {
  const slugPreviewRoot = join(boardRoot, 'state/preview-apps', slug);
  await mkdir(slugPreviewRoot, { recursive: true });
  const targetDir = join(slugPreviewRoot, runId);
  const staging = await mkdtemp(join(slugPreviewRoot, '.preview-stage-'));
  try {
    await copyDirectoryTree(outStageDir, staging);
    await rm(targetDir, { recursive: true, force: true }).catch(() => {});
    await rename(staging, targetDir);
  } catch (err) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  let entries;
  try { entries = await readdir(slugPreviewRoot, { withFileTypes: true }); }
  catch { return; }
  for (const entry of entries) {
    if (entry.name === runId || entry.name.startsWith('.preview-stage-')) continue;
    await rm(join(slugPreviewRoot, entry.name), { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Executes a custom static-site public-board tab build deterministically on the project's computer (zero LLM calls):
 * checks out the trusted default branch into `$BOARD_REPO_DIR` (`cwd`), injects read-only `$BOARD_SCRIPTS_DIR` and
 * `$BOARD_PREV_DIR` plus `$BOARD_OUT_DIR` / `$BOARD_STATE_DIR` / `$BOARD_BASE_PATH` / `$BOARD_CACHE_DIR`,
 * retrieves verified static-site outputs via chunked compressed bundles, runs off-main-thread fail-closed scanning,
 * and either returns a non-mutating `dry_run` preview or atomically publishes in `publish` mode.
 */
export async function runBoardExtension(
  deps: BoardExtensionRunnerDeps,
  req: RunBoardExtensionRequest,
): Promise<BoardExtensionRunView> {
  const { store } = deps;
  const extRow = await getBoardExtensionRow(store, req.repositoryId, req.slug);
  if (!extRow) return fail(404, 'board_extension_not_found');
  const ext: BoardExtensionView = projectExtensionRow(extRow);

  if (req.draft && req.mode !== 'dry_run') {
    return fail(400, 'board_extension_draft_dry_run_only', 'draft');
  }
  if (req.scriptOverrides?.length && req.mode !== 'dry_run') {
    return fail(400, 'board_extension_script_overrides_dry_run_only', 'script_overrides');
  }
  if (req.mode === 'publish' && !ext.enabled) {
    return fail(409, 'board_extension_disabled');
  }

  const command = req.draft?.command ?? ext.command;
  const outputDir = req.draft !== undefined ? req.draft.output_dir : ext.output_dir;
  const routingMode: BoardExtensionRoutingMode = req.draft?.routing_mode ?? ext.routing_mode;
  const runtime: BoardExtensionRuntime = req.draft?.runtime ?? ext.runtime;

  const hasIndependentOrigin = Boolean(independentBoardOrigin(store));
  if (req.mode === 'publish' && !hasIndependentOrigin) {
    return fail(409, 'board_origin_required');
  }
  if (
    req.mode === 'publish'
    && !(await publishedRepositories(store, req.repositoryId)).some(row => String(row.repository_id) === req.repositoryId)
  ) {
    return fail(409, 'board_not_enabled');
  }

  const { accountId, repoRow, fullName } = await resolveRepositoryAndAccount(store, req.repositoryId);
  const runId = randomId();
  const startedAt = deps.now();
  const createdAtIso = new Date(startedAt).toISOString();

  const persistRun = req.persistRunRecord !== false;
  if (persistRun) {
    await store.pg.sql`INSERT INTO public_board_extension_runs
        (id, extension_id, repository_id, mode, trigger_kind, trigger_ref, status, started_at, created_at)
       VALUES (${runId}, ${ext.id}, ${req.repositoryId}, ${req.mode}, ${req.triggerKind}, ${req.triggerRef ?? null}, 'running', ${startedAt}, ${new Date(startedAt)})`;
  }

  const finishRun = async (result: {
    status: BoardExtensionRunStatus;
    outputBytes?: number;
    outputFiles?: number;
    logExcerpt?: string | null;
    preview?: Json | null;
    errorCode?: string | null;
    errorMessage?: string | null;
  }): Promise<BoardExtensionRunView> => {
    const finishedAt = deps.now();
    const durationMs = Math.max(0, finishedAt - startedAt);
    if (persistRun) {
      await store.pg.transaction(async sql => {
        await sql`UPDATE public_board_extension_runs
              SET status=${result.status}, finished_at=${finishedAt}, duration_ms=${durationMs}, output_bytes=${result.outputBytes ?? 0},
                  output_files=${result.outputFiles ?? 0}, log_excerpt=${result.logExcerpt ?? null},
                  preview_json=${result.preview ? JSON.stringify(result.preview) : null}, error_code=${result.errorCode ?? null},
                  error_message=${result.errorMessage ?? null}
            WHERE id=${runId}`;
        if (req.mode === 'publish' && result.errorCode !== 'board_extension_publish_aborted') {
          if (result.status === 'succeeded') {
            await sql`UPDATE public_board_extensions SET last_collected_at=${finishedAt}, last_status='succeeded', last_error=NULL WHERE id=${ext.id}`;
          } else {
            await sql`UPDATE public_board_extensions SET last_status=${result.status}, last_error=${result.errorCode || 'collection_failed'} WHERE id=${ext.id}`;
          }
        }
        await pruneBoardExtensionRuns(store, ext.id);
      });
      const stored = await getBoardExtensionRun(store, ext.id, runId);
      if (stored) return stored;
    }
    return {
      id: runId,
      extension_id: ext.id,
      repository_id: req.repositoryId,
      mode: req.mode,
      trigger_kind: req.triggerKind,
      trigger_ref: req.triggerRef ?? null,
      status: result.status,
      started_at: startedAt,
      finished_at: finishedAt,
      duration_ms: durationMs,
      output_bytes: result.outputBytes ?? 0,
      output_files: result.outputFiles ?? 0,
      log_excerpt: result.logExcerpt ?? null,
      preview: result.preview ?? null,
      error_code: result.errorCode ?? null,
      error_message: result.errorMessage ?? null,
      created_at: createdAtIso,
    };
  };

  if (!command.trim()) {
    return await finishRun({
      status: 'rejected',
      errorCode: 'invalid_board_extension_command',
      errorMessage: 'Build command must not be empty.',
    });
  }

  const accountType = (await store.pg.sql`SELECT type FROM accounts WHERE id=${accountId}`)[0]?.type;
  const githubIsApp = accountType === 'github_app';
  if (runtime.github_read && !githubIsApp) {
    return await finishRun({
      status: 'rejected',
      errorCode: 'board_github_read_requires_github_app',
      errorMessage: 'runtime.github_read is only supported on GitHub App installations so read-only installation tokens can be minted safely.',
    });
  }

  if (!deps.manager) {
    return await finishRun({
      status: 'failed',
      errorCode: 'project_computer_unavailable',
      errorMessage: 'Project computer manager is not configured on this control plane.',
    });
  }

  let computerState: any;
  try {
    computerState = await deps.manager.call('GET', `/v1/projects/${req.repositoryId}`, undefined, 15_000);
  } catch {
    computerState = null;
  }
  const computerReady = Boolean(
    computerState
    && (computerState.state === 'ready' || computerState.state === 'busy')
    && Number.isSafeInteger(computerState.generation),
  );
  if (!computerReady) {
    return await finishRun({
      status: 'failed',
      errorCode: 'project_computer_unavailable',
      errorMessage: `Project computer is not ready (state=${String(computerState?.state || 'missing')}).`,
    });
  }

  const generation = Number(computerState.generation);
  const workspaceId = randomId();
  const redactor = new Redactor();
  for (const v of configuredRedactor(store).values) redactor.addExact(v);
  for (const v of configuredRedactor(store, req.repositoryId).values) redactor.addExact(v);

  let runActive = true;
  let workspaceCreated = false;
  let githubToken: string | null = null;
  let githubBucket: Bucket | undefined;
  let githubProxyGrant: { grant: string; close: () => void } | null = null;
  let secretGrant: { payload: Json; close: () => void } | null = null;
  let sshGrant: { payload: Json; close: () => void } | null = null;
  let logExcerpt: string | null = null;
  let outStageDir: string | null = null;
  let stateStageDir: string | null = null;

  try {
    // 1. Always check out the trusted default branch into $BOARD_REPO_DIR (control plane only; never untrusted PRs).
    const github = new GitHub(store, repoRow, redactor, async () => {}, deps.apiUrl);
    await github.connect(false, undefined, READ_GITHUB_PERMISSIONS, false);
    githubToken = github.token;
    githubBucket = github.bucket;
    if (githubToken) redactor.addExact(githubToken);

    const checkout = await prepareDefaultBranchCheckout(deps, deps.manager, req.repositoryId, generation, workspaceId, github, redactor);
    workspaceCreated = true;
    // Minimize installation token lifetime when the build does not request runtime GitHub API access.
    if (!runtime.github_read && githubToken && githubIsApp) {
      await storeGithubGateway(store).revokeToken(deps.apiUrl, githubToken, { by: 'board_extension', bucket: githubBucket }).catch(() => false);
      githubToken = null;
    }

    // 2. Pack & upload project independent board scripts ($BOARD_SCRIPTS_DIR, with optional in-memory dry_run
    //    scriptOverrides that also undergo strict fail-closed scanning without touching disk), read-only project
    //    board data ($BOARD_DATA_DIR), previous published site ($BOARD_PREV_DIR), and persisted private state.
    const baseScriptFiles = await loadBoardScriptsForRun(deps.boardDirectory, req.repositoryId);
    const scriptFiles = req.scriptOverrides?.length
      ? validateAndStageScriptChanges(baseScriptFiles, req.scriptOverrides, [...redactor.values]).mergedFiles
      : baseScriptFiles;
    const scriptParts = await uploadSeedBundle(deps.manager, req.repositoryId, generation, workspaceId, 'seed-scripts', scriptFiles);

    const dataFiles = await loadBoardDataForRun(deps.boardDirectory, req.repositoryId);
    const dataParts = await uploadSeedBundle(deps.manager, req.repositoryId, generation, workspaceId, 'seed-data', dataFiles);

    const boardRoot = resolve(deps.boardDirectory, accountId, req.repositoryId);
    const [jobRow] = await store.pg.sql`SELECT active_path FROM public_board_jobs WHERE account_id=${accountId} AND repository_id=${req.repositoryId}`;
    const prevAppDir = typeof jobRow?.active_path === 'string' && jobRow.active_path
      ? join(jobRow.active_path, 'board/apps', ext.slug)
      : join(boardRoot, 'state/published-apps', ext.slug);
    const prevFiles = await readLocalTreeFiles(prevAppDir, {
      maxBytes: Math.min(runtime.max_output_bytes, BOARD_EXTENSION_LIMITS.max_output_bytes_project_admin),
      maxFiles: BOARD_EXTENSION_LIMITS.max_output_files,
    });
    const prevParts = await uploadSeedBundle(deps.manager, req.repositoryId, generation, workspaceId, 'seed-prev', prevFiles);

    const stateDir = join(boardRoot, 'state/extensions', ext.slug);
    const stateSeedFiles = await readLocalTreeFiles(stateDir, {
      maxBytes: BOARD_EXTENSION_LIMITS.max_state_bytes,
      maxFiles: BOARD_EXTENSION_LIMITS.max_state_files,
    });
    const stateParts = await uploadSeedBundle(deps.manager, req.repositoryId, generation, workspaceId, 'seed-state', stateSeedFiles);

    const basePath = `/boards/${fullName.toLowerCase()}/apps/${ext.slug}/`;
    const triggerPayload = {
      kind: req.triggerKind,
      ref: req.triggerRef ?? null,
      repository: fullName,
      slug: ext.slug,
      mode: req.mode,
      default_branch: checkout.defaultBranch,
      commit_sha: checkout.commitSha,
      ...(req.triggerContext || {}),
    };
    await uploadContextFile(
      deps.manager,
      req.repositoryId,
      generation,
      workspaceId,
      'trigger.json',
      Buffer.from(JSON.stringify(triggerPayload), 'utf8'),
    );
    await uploadContextFile(
      deps.manager,
      req.repositoryId,
      generation,
      workspaceId,
      '_runner/config.json',
      Buffer.from(JSON.stringify({
        repository_id: req.repositoryId,
        command,
        output_dir: outputDir,
        repo: fullName,
        slug: ext.slug,
        mode: req.mode,
        base_path: basePath,
        script_parts: scriptParts,
        data_parts: dataParts,
        prev_parts: prevParts,
        state_parts: stateParts,
        allowed_extensions: [...ALLOWED_APP_OUTPUT_EXTENSIONS],
        max_output_bytes: runtime.max_output_bytes,
        max_output_files: BOARD_EXTENSION_LIMITS.max_output_files,
        max_state_bytes: BOARD_EXTENSION_LIMITS.max_state_bytes,
        max_state_files: BOARD_EXTENSION_LIMITS.max_state_files,
        max_single_file_bytes: Math.min(runtime.max_output_bytes, BOARD_EXTENSION_LIMITS.max_single_output_file_bytes),
        has_github_proxy: runtime.github_read && githubIsApp && Boolean(githubToken),
      }), 'utf8'),
    );
    await uploadContextFile(
      deps.manager,
      req.repositoryId,
      generation,
      workspaceId,
      '_runner/run.mjs',
      Buffer.from(CONTAINER_WRAPPER_SCRIPT, 'utf8'),
    );

    // 3. Issue narrow read-only secret grant (single environment + optional unified GitHub proxy grant) & explicit SSH aliases.
    // The real GitHub installation token stays on the control plane; container scripts reach GitHub via the paced proxy.
    if (runtime.github_read && githubIsApp && githubToken) {
      githubProxyGrant = githubProxyAccess.issue({
        store,
        apiUrl: deps.apiUrl,
        token: githubToken,
        bucket: githubBucket,
        readOnly: true,
        priority: 'background',
        allowedRepoFullName: fullName,
        allowedRepoId: req.repositoryId,
        live: () => runActive,
      });
      redactor.addExact(githubProxyGrant.grant);
    }
    if (runtime.secret_environment || githubProxyGrant) {
      const issued = secretAccess.issue({
        store,
        repository: req.repositoryId,
        task: `board-ext:${runId}`,
        trusted: true,
        live: () => runActive,
        allowedEnvironments: runtime.secret_environment ? [runtime.secret_environment] : [],
        allowAdd: false,
        ...(githubProxyGrant
          ? {
              ephemeralEnvironment: {
                name: EPHEMERAL_GITHUB_SECRET_ENV,
                variables: { GITHUB_PROXY_GRANT: githubProxyGrant.grant },
              },
            }
          : {}),
      });
      secretGrant = { payload: issued.payload as unknown as Json, close: issued.close };
    }
    if (runtime.ssh_target_aliases.length > 0) {
      const issued = sshAccess.issue({
        store,
        repository: req.repositoryId,
        task: `board-ext:${runId}`,
        trusted: true,
        live: () => runActive,
        allowedAliases: runtime.ssh_target_aliases,
      });
      if (issued) sshGrant = { payload: issued.payload as unknown as Json, close: issued.close };
    }

    // 4. Execute the deterministic build script on the project computer.
    const timeoutMs = runtime.timeout_seconds * 1000;
    const cmdResult = await execRunner(
      deps.manager,
      req.repositoryId,
      generation,
      {
        type: 'workspace_command',
        workspace_id: workspaceId,
        command: 'node ../context/_runner/run.mjs',
        timeout_ms: timeoutMs,
        keep_background: false,
      },
      {
        timeoutMs: timeoutMs + 60_000,
        ssh: sshGrant?.payload,
        secrets: secretGrant?.payload,
      },
    );
    logExcerpt = clipLogExcerpt(String(cmdResult?.output ?? ''), redactor);

    if (cmdResult?.timed_out) {
      return await finishRun({
        status: 'failed',
        logExcerpt,
        errorCode: 'board_extension_timeout',
        errorMessage: `Build script timed out after ${runtime.timeout_seconds}s.`,
      });
    }
    const rawExitCode = cmdResult?.exit_code ?? cmdResult?.code;
    const signal = typeof cmdResult?.signal === 'string' && cmdResult.signal ? cmdResult.signal : null;
    const exitCode = rawExitCode == null ? -1 : Number(rawExitCode);
    if (rawExitCode == null || exitCode !== 0) {
      const marker = parseRunnerErrorMarker(String(cmdResult?.output ?? ''));
      const isRejected = marker && marker.code.startsWith('board_output_');
      return await finishRun({
        status: isRejected ? 'rejected' : 'failed',
        logExcerpt,
        errorCode: marker?.code || 'board_extension_command_failed',
        errorMessage: marker
          ? redactor.text(marker.detail || marker.code)
          : (rawExitCode == null && signal
            ? `Build command terminated by signal ${signal}.`
            : `Build command exited with code ${exitCode}.`),
      });
    }

    // 5. Retrieve verified manifest and stream output/state bundles directly to temp staging directories on disk.
    const manifestBytes = await downloadExportedFile(
      deps.manager,
      req.repositoryId,
      generation,
      workspaceId,
      '../context/_runner/manifest.json',
      8 * 1024 * 1024,
    );
    const manifest = JSON.parse(manifestBytes.toString('utf8')) as {
      format?: string;
      out?: Array<{ path: string; size: number }>;
      out_parts?: Array<{ file: string; size: number; raw_bytes: number; count: number }>;
      state?: Array<{ path: string; size: number }>;
      state_parts?: Array<{ file: string; size: number; raw_bytes: number; count: number }>;
    };

    outStageDir = await mkdtemp(join(tmpdir(), 'board-ext-out-'));
    stateStageDir = await mkdtemp(join(tmpdir(), 'board-ext-state-'));
    const outFileMetas: CollectedBoardFileMeta[] = [];
    const seenOutLower = new Set<string>();
    let totalOutBytes = 0;

    if (manifest.format === 'lpbb1' && Array.isArray(manifest.out_parts)) {
      for (const part of manifest.out_parts) {
        if (!part || typeof part.file !== 'string' || !/^out-part-\d+\.bin$/.test(part.file)) {
          throw Object.assign(new Error('board_output_export_invalid'), { runnerCode: 'board_output_export_invalid' });
        }
        const remainingBytes = runtime.max_output_bytes - totalOutBytes;
        const remainingFiles = BOARD_EXTENSION_LIMITS.max_output_files - outFileMetas.length;
        if (remainingBytes < 0 || remainingFiles <= 0) {
          throw Object.assign(new Error('Output limits exceeded.'), { runnerCode: 'board_output_size_limit_exceeded' });
        }
        const partBytes = await downloadExportedFile(
          deps.manager,
          req.repositoryId,
          generation,
          workspaceId,
          `../context/_runner/${part.file}`,
          MAX_SINGLE_EXPORT_BYTES,
        );
        const maxDecompressed = Math.min(
          remainingBytes + remainingFiles * 1048,
          Math.max(Number(part.raw_bytes || 0), 0) + 1024,
        );
        const unpacked = await unpackBoardBundlePartToDir(partBytes, outStageDir, {
          forbidHidden: true,
          allowedExtensions: ALLOWED_APP_OUTPUT_EXTENSIONS,
          maxDecompressedBytes: Math.max(1024, maxDecompressed),
          maxRemainingFiles: remainingFiles,
          maxRemainingBytes: remainingBytes,
          maxSingleFileBytes: Math.min(runtime.max_output_bytes, BOARD_EXTENSION_LIMITS.max_single_output_file_bytes),
          seenLower: seenOutLower,
          fileMetas: outFileMetas,
        });
        totalOutBytes += unpacked.addedBytes;
      }
    } else {
      // Compatibility fallback for simple unit-test mock managers that populate ../context/out/* directly.
      const rawOutList = Array.isArray(manifest.out) ? manifest.out : [];
      if (rawOutList.length > BOARD_EXTENSION_LIMITS.max_output_files) {
        return await finishRun({
          status: 'rejected',
          logExcerpt,
          errorCode: 'board_output_file_limit_exceeded',
          errorMessage: `Output file count ${rawOutList.length} exceeds limit ${BOARD_EXTENSION_LIMITS.max_output_files}.`,
        });
      }
      for (const item of rawOutList) {
        const checked = validateBoardRelativePath(item?.path, { forbidHidden: true });
        if (!checked.ok) {
          return await finishRun({
            status: 'rejected',
            logExcerpt,
            errorCode: checked.code,
            errorMessage: checked.reason,
          });
        }
        const lower = checked.path.toLowerCase();
        if (seenOutLower.has(lower)) {
          return await finishRun({
            status: 'rejected',
            logExcerpt,
            errorCode: 'board_output_duplicate_path',
            errorMessage: `Duplicate output file path: ${checked.path}`,
          });
        }
        seenOutLower.add(lower);
        if (!ALLOWED_APP_OUTPUT_EXTENSIONS.has(extname(checked.path).toLowerCase())) {
          return await finishRun({
            status: 'rejected',
            logExcerpt,
            errorCode: 'board_output_unsupported_file_type',
            errorMessage: `Unsupported static site file type for ${checked.path}.`,
          });
        }
        const expectedSize = Number(item?.size ?? 0);
        const maxSingle = Math.min(runtime.max_output_bytes, BOARD_EXTENSION_LIMITS.max_single_output_file_bytes);
        if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || expectedSize > maxSingle) {
          return await finishRun({
            status: 'rejected',
            logExcerpt,
            errorCode: 'board_output_file_too_large',
            errorMessage: `Invalid output file size for ${checked.path}.`,
          });
        }
        const bytes = expectedSize === 0
          ? Buffer.alloc(0)
          : await downloadExportedFile(
              deps.manager,
              req.repositoryId,
              generation,
              workspaceId,
              `../context/out/${checked.path}`,
              maxSingle,
            );
        totalOutBytes += bytes.length;
        if (totalOutBytes > runtime.max_output_bytes) {
          return await finishRun({
            status: 'rejected',
            logExcerpt,
            errorCode: 'board_output_size_limit_exceeded',
            errorMessage: `Total output size exceeds limit (${runtime.max_output_bytes} bytes).`,
          });
        }
        const dst = join(outStageDir, ...checked.path.split('/'));
        await mkdir(dirname(dst), { recursive: true });
        await writeFile(dst, bytes, { mode: 0o600 });
        outFileMetas.push({ path: checked.path, bytes: bytes.length });
      }
    }

    if (!outFileMetas.some(f => f.path === 'index.html')) {
      return await finishRun({
        status: 'rejected',
        outputBytes: totalOutBytes,
        outputFiles: outFileMetas.length,
        logExcerpt,
        errorCode: 'board_output_index_missing',
        errorMessage: 'Static site output must contain index.html at root.',
      });
    }

    // Retrieve private persistent state in publish mode.
    if (req.mode === 'publish') {
      const stateMetas: CollectedBoardFileMeta[] = [];
      const seenStateLower = new Set<string>();
      let totalStateBytes = 0;
      if (manifest.format === 'lpbb1' && Array.isArray(manifest.state_parts)) {
        for (const part of manifest.state_parts) {
          if (!part || typeof part.file !== 'string' || !/^state-part-\d+\.bin$/.test(part.file)) {
            throw Object.assign(new Error('board_state_export_invalid'), { runnerCode: 'board_state_export_invalid' });
          }
          const remainingBytes = BOARD_EXTENSION_LIMITS.max_state_bytes - totalStateBytes;
          const remainingFiles = BOARD_EXTENSION_LIMITS.max_state_files - stateMetas.length;
          if (remainingBytes < 0 || remainingFiles <= 0) {
            throw Object.assign(new Error('State limits exceeded.'), { runnerCode: 'board_state_size_limit_exceeded' });
          }
          const partBytes = await downloadExportedFile(
            deps.manager,
            req.repositoryId,
            generation,
            workspaceId,
            `../context/_runner/${part.file}`,
            MAX_SINGLE_EXPORT_BYTES,
          );
          const maxDecompressed = Math.min(
            remainingBytes + remainingFiles * 1048,
            Math.max(Number(part.raw_bytes || 0), 0) + 1024,
          );
          const unpacked = await unpackBoardBundlePartToDir(partBytes, stateStageDir, {
            forbidHidden: false,
            maxDecompressedBytes: Math.max(1024, maxDecompressed),
            maxRemainingFiles: remainingFiles,
            maxRemainingBytes: remainingBytes,
            maxSingleFileBytes: Math.min(BOARD_EXTENSION_LIMITS.max_state_bytes, BOARD_EXTENSION_LIMITS.max_single_output_file_bytes),
            seenLower: seenStateLower,
            fileMetas: stateMetas,
          });
          totalStateBytes += unpacked.addedBytes;
        }
      } else {
        const rawStateList = Array.isArray(manifest.state) ? manifest.state : [];
        if (rawStateList.length > BOARD_EXTENSION_LIMITS.max_state_files) {
          return await finishRun({
            status: 'rejected',
            logExcerpt,
            errorCode: 'board_state_file_limit_exceeded',
            errorMessage: `State file count ${rawStateList.length} exceeds limit ${BOARD_EXTENSION_LIMITS.max_state_files}.`,
          });
        }
        for (const item of rawStateList) {
          const checked = validateBoardRelativePath(item?.path, { forbidHidden: false });
          if (!checked.ok) {
            return await finishRun({
              status: 'rejected',
              logExcerpt,
              errorCode: checked.code,
              errorMessage: checked.reason,
            });
          }
          const expectedSize = Number(item?.size ?? 0);
          if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || expectedSize > BOARD_EXTENSION_LIMITS.max_state_bytes) {
            return await finishRun({
              status: 'rejected',
              logExcerpt,
              errorCode: 'board_state_file_too_large',
              errorMessage: `Invalid state file size for ${checked.path}.`,
            });
          }
          const bytes = expectedSize === 0
            ? Buffer.alloc(0)
            : await downloadExportedFile(
                deps.manager,
                req.repositoryId,
                generation,
                workspaceId,
                `../context/state/${checked.path}`,
                BOARD_EXTENSION_LIMITS.max_state_bytes,
              );
          totalStateBytes += bytes.length;
          if (totalStateBytes > BOARD_EXTENSION_LIMITS.max_state_bytes) {
            return await finishRun({
              status: 'rejected',
              logExcerpt,
              errorCode: 'board_state_size_limit_exceeded',
              errorMessage: `Total state size exceeds limit (${BOARD_EXTENSION_LIMITS.max_state_bytes} bytes).`,
            });
          }
          const dst = join(stateStageDir, ...checked.path.split('/'));
          await mkdir(dirname(dst), { recursive: true });
          await writeFile(dst, bytes, { mode: 0o600 });
        }
      }
    }

    const redactorValues = [...redactor.values];

    // 6. Off-main-thread fail-closed security scan (and JSON syntax check) on all static-site output files.
    try {
      await runScanBoardDirectoryWorker({
        directory: outStageDir,
        redactorValues,
        validateJson: true,
      });
    } catch (scanErr) {
      if (scanErr instanceof BoardStagingSecurityError) {
        return await finishRun({
          status: 'rejected',
          outputBytes: totalOutBytes,
          outputFiles: outFileMetas.length,
          logExcerpt,
          errorCode: scanErr.code,
          errorMessage: `Blocked output file ${scanErr.file} (${scanErr.reason}).`,
        });
      }
      if ((scanErr as any)?.code === 'board_output_invalid_json') {
        return await finishRun({
          status: 'rejected',
          outputBytes: totalOutBytes,
          outputFiles: outFileMetas.length,
          logExcerpt,
          errorCode: 'board_output_invalid_json',
          errorMessage: redactor.text(scanErr instanceof Error ? scanErr.message : String(scanErr)).slice(0, 500),
        });
      }
      throw scanErr;
    }

    // 7. Dry-run persists verified static preview into state/preview-apps/<slug>/<runId>/ (cleaning older
    //    previews for the same slug) without mutating active_path, state/published-apps, or state/extensions.
    if (req.mode === 'dry_run') {
      await saveDryRunPreviewArtifact(boardRoot, ext.slug, runId, outStageDir);
      const preview = buildDryRunPreview(routingMode, outputDir, hasIndependentOrigin, outFileMetas, totalOutBytes, checkout.commitSha, runId);
      return await finishRun({
        status: 'succeeded',
        outputBytes: totalOutBytes,
        outputFiles: outFileMetas.length,
        logExcerpt,
        preview,
      });
    }

    // 8. Publish mode: atomically merge into live board snapshot and persist private state.
    const finishedAt = deps.now();
    await deps.publishOutputs({
      accountId,
      repositoryId: req.repositoryId,
      extensionId: ext.id,
      expectedRevision: ext.revision,
      fullName,
      slug: ext.slug,
      appStageDir: outStageDir,
      stateStageDir,
      redactorValues,
      finishedAt,
    });

    return await finishRun({
      status: 'succeeded',
      outputBytes: totalOutBytes,
      outputFiles: outFileMetas.length,
      logExcerpt,
    });
  } catch (err) {
    if (err instanceof BoardStagingSecurityError) {
      return await finishRun({
        status: 'rejected',
        logExcerpt,
        errorCode: err.code,
        errorMessage: `Blocked output file ${err.file} (${err.reason}).`,
      });
    }
    const code = typeof (err as any)?.code === 'string' && String((err as any).code).startsWith('board_output_')
      ? String((err as any).code)
      : typeof (err as any)?.runnerCode === 'string'
        ? String((err as any).runnerCode)
        : 'board_extension_run_failed';
    const status: BoardExtensionRunStatus = code.startsWith('board_output_') || code.startsWith('board_state_') ? 'rejected' : 'failed';
    const message = redactor.text(err instanceof Error ? err.message : String(err)).slice(0, 500);
    return await finishRun({
      status,
      logExcerpt,
      errorCode: code,
      errorMessage: message,
    });
  } finally {
    runActive = false;
    try { githubProxyGrant?.close(); } catch {}
    try { secretGrant?.close(); } catch {}
    try { sshGrant?.close(); } catch {}
    if (githubToken && githubIsApp) {
      await storeGithubGateway(store).revokeToken(deps.apiUrl, githubToken, { by: 'board_extension', bucket: githubBucket }).catch(() => false);
    }
    if (outStageDir) await rm(outStageDir, { recursive: true, force: true }).catch(() => {});
    if (stateStageDir) await rm(stateStageDir, { recursive: true, force: true }).catch(() => {});
    if (workspaceCreated) {
      await execRunner(deps.manager, req.repositoryId, generation, {
        type: 'reap',
        workspace_id: workspaceId,
      }, { timeoutMs: 20_000 }).catch(() => {});
      await execRunner(deps.manager, req.repositoryId, generation, {
        type: 'tasks_remove',
        entries: [{ name: workspaceId, active_at: Number.MAX_SAFE_INTEGER }],
      }, { timeoutMs: 30_000 }).catch(() => {});
    }
  }
}
