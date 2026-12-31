import { isMainThread, parentPort } from 'node:worker_threads';
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import {
  EVENT_FILTER_DECISION_SET,
  EVENT_FILTER_LIMITS,
  type EventFilterDecision,
  type EventFilterErrorCode,
  type EventFilterResult,
} from './types.js';
import {
  AUTOMATION_SCRIPT_LIMITS,
  AUTOMATION_SCRIPT_OUTCOME_SET,
  type AutomationScriptErrorCode,
  type AutomationScriptLogEntry,
  type AutomationScriptLogLevel,
  type AutomationScriptOutcome,
} from './action-script-sdk.js';

export interface SandboxValidateRequest {
  id: number;
  kind: 'validate';
  script: string;
  timeout_ms: number;
}

export interface SandboxEvaluateRequest {
  id: number;
  kind: 'evaluate';
  script: string;
  event_json: string;
  timeout_ms: number;
}

export interface SandboxDryRunRequest {
  id: number;
  kind: 'dry_run';
  script: string;
  event_jsons: string[];
  timeout_ms: number;
  total_budget_ms: number;
}

export interface SandboxValidateActionRequest {
  id: number;
  kind: 'validate_action';
  script: string;
  timeout_ms: number;
}

export interface SandboxRunActionRequest {
  id: number;
  kind: 'run_action';
  script: string;
  event_json: string;
  rule_json: string;
  dry_run: boolean;
  max_cpu_ms: number;
  max_wall_ms: number;
  max_github_reads: number;
  max_writes: number;
  max_logs: number;
}

export interface SandboxHostReplyMessage {
  id: number;
  kind: 'host_reply';
  call_id: number;
  result_json: string;
}

export type SandboxWorkerRequest =
  | SandboxValidateRequest
  | SandboxEvaluateRequest
  | SandboxDryRunRequest
  | SandboxValidateActionRequest
  | SandboxRunActionRequest
  | SandboxHostReplyMessage;

export interface SandboxValidateResponse {
  id: number;
  kind: 'validate';
  valid: boolean;
  error_code?: EventFilterErrorCode;
  reason?: string;
  line?: number | null;
  column?: number | null;
}

export interface SandboxEvaluateResponse {
  id: number;
  kind: 'evaluate';
  result: EventFilterResult;
}

export interface SandboxDryRunResponse {
  id: number;
  kind: 'dry_run';
  truncated_by_budget: boolean;
  results: EventFilterResult[];
}

export interface SandboxValidateActionResponse {
  id: number;
  kind: 'validate_action';
  valid: boolean;
  error_code?: AutomationScriptErrorCode;
  reason?: string;
  line?: number | null;
  column?: number | null;
}

export interface SandboxHostCallMessage {
  id: number;
  kind: 'host_call';
  call_id: number;
  op: 'github.read' | 'github.graphql' | 'github.write' | 'workflow.dispatch' | 'board.write';
  payload_json: string;
}

export interface SandboxRunActionResponse {
  id: number;
  kind: 'run_action';
  ok: boolean;
  outcome: AutomationScriptOutcome | 'error';
  summary?: string;
  reason?: string;
  data_json?: string | null;
  hints_json?: string | null;
  error_code?: AutomationScriptErrorCode;
  line?: number | null;
  column?: number | null;
  stack?: string | null;
  duration_ms: number;
  logs: AutomationScriptLogEntry[];
  reads_count: number;
  writes_count: number;
}

export type SandboxWorkerResponse =
  | SandboxValidateResponse
  | SandboxEvaluateResponse
  | SandboxDryRunResponse
  | SandboxValidateActionResponse
  | SandboxHostCallMessage
  | SandboxRunActionResponse;

/** Longest wall time of one script run. It stays below the pool's watchdog, which would replace the whole worker. */
const MAX_SCRIPT_WALL_MS = 1_000;

/**
 * Pure ES2020 helper runtime injected inside each isolated QuickJS context.
 * Zero host bindings, zero I/O, linear-time glob matching (ReDoS-safe).
 */
const HARNESS_CODE = `
(function __lpCreateHarness() {
  function deepFreeze(obj, seen) {
    if (obj === null || typeof obj !== 'object') return obj;
    if (!seen) seen = new Set();
    if (seen.has(obj)) return obj;
    seen.add(obj);
    Object.freeze(obj);
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      deepFreeze(obj[keys[i]], seen);
    }
    return obj;
  }

  function glob(value, pattern, caseInsensitive) {
    if (typeof value !== 'string' || typeof pattern !== 'string') return false;
    const src = caseInsensitive ? value.toLowerCase() : value;
    const pat = (caseInsensitive ? pattern.toLowerCase() : pattern).trim();
    if (!pat) return false;
    if (pat === '*' || pat === '**') return true;
    const norm = pat.replace(/\\*{2,}/g, '*');
    let si = 0, pi = 0, starIdx = -1, matchIdx = 0;
    while (si < src.length) {
      if (pi < norm.length && (norm[pi] === '?' || norm[pi] === src[si])) {
        si++;
        pi++;
      } else if (pi < norm.length && norm[pi] === '*') {
        starIdx = pi;
        matchIdx = si;
        pi++;
      } else if (starIdx !== -1) {
        pi = starIdx + 1;
        matchIdx++;
        si = matchIdx;
      } else {
        return false;
      }
    }
    while (pi < norm.length && norm[pi] === '*') pi++;
    return pi === norm.length;
  }

  function pathGlob(filePath, pattern) {
    if (typeof filePath !== 'string' || typeof pattern !== 'string') return false;
    const p = filePath.replace(/^\\/+/, '').trim();
    const pat = pattern.replace(/^\\/+/, '').trim();
    if (!p || !pat) return false;
    if (pat === '**' || pat === '*') return true;
    if (pat.endsWith('/')) return p.startsWith(pat);
    if (!pat.includes('**') && pat.includes('/')) {
      const pSegs = pat.split('/');
      const fSegs = p.split('/');
      if (pSegs.length !== fSegs.length) return false;
      for (let i = 0; i < pSegs.length; i++) {
        if (!glob(fSegs[i], pSegs[i], false)) return false;
      }
      return true;
    }
    if (!pat.includes('/') && !pat.includes('**')) {
      const parts = p.split('/');
      const base = parts[parts.length - 1] || p;
      return glob(p, pat, false) || glob(base, pat, false);
    }
    const pSegs = pat.split('/');
    const fSegs = p.split('/');
    const memo = Object.create(null);
    function dp(fi, pi) {
      if (fi === fSegs.length && pi === pSegs.length) return true;
      if (pi === pSegs.length) return false;
      const key = fi * (pSegs.length + 1) + pi;
      if (key in memo) return memo[key];
      let ok = false;
      const seg = pSegs[pi];
      if (seg === '**') {
        ok = dp(fi, pi + 1) || (fi < fSegs.length && dp(fi + 1, pi));
      } else if (fi < fSegs.length && glob(fSegs[fi], seg, false)) {
        ok = dp(fi + 1, pi + 1);
      }
      memo[key] = ok;
      return ok;
    }
    return dp(0, 0);
  }

  function arr(value) {
    return Array.isArray(value) ? value : [];
  }

  function str(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function lower(value) {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
  }

  function anyPathMatch(paths, patterns) {
    const list = arr(paths);
    const pats = Array.isArray(patterns) ? patterns : (typeof patterns === 'string' ? [patterns] : []);
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (typeof item !== 'string') continue;
      for (let j = 0; j < pats.length; j++) {
        if (typeof pats[j] === 'string' && pathGlob(item, pats[j])) return true;
      }
    }
    return false;
  }

  function hasLabel(labels, name) {
    const target = lower(name);
    if (!target) return false;
    const list = arr(labels);
    for (let i = 0; i < list.length; i++) {
      if (lower(list[i]) === target) return true;
    }
    return false;
  }

  function hasAnyLabel(labels, names) {
    const targets = arr(names);
    for (let i = 0; i < targets.length; i++) {
      if (hasLabel(labels, targets[i])) return true;
    }
    return false;
  }

  function includesAny(text, keywords) {
    const hay = lower(text);
    if (!hay) return false;
    const list = Array.isArray(keywords) ? keywords : (typeof keywords === 'string' ? [keywords] : []);
    for (let i = 0; i < list.length; i++) {
      const kw = lower(list[i]);
      if (kw && hay.includes(kw)) return true;
    }
    return false;
  }

  const helpers = Object.freeze({
    glob,
    pathGlob,
    anyPathMatch,
    hasLabel,
    hasAnyLabel,
    includesAny,
    lower,
    str,
    arr,
  });

  return function __lpInvoke(filterFn, eventJson) {
    const event = deepFreeze(JSON.parse(eventJson));
    const raw = filterFn(event, helpers);
    if (raw !== null && (typeof raw === 'object' || typeof raw === 'function') && typeof raw.then === 'function') {
      return JSON.stringify({ __invalid: 'filter() must return synchronously and cannot be async or return a Promise.' });
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return JSON.stringify({ __invalid: 'filter() must return an object { decision, reason, tags? }.' });
    }
    const decision = raw.decision;
    const reason = raw.reason;
    const tags = raw.tags;
    return JSON.stringify({ __ok: true, decision, reason, tags });
  };
})();
`;

let modulePromise: Promise<QuickJSWASMModule> | null = null;

// Hard WebAssembly linear memory ceiling (256 pages = 16 MiB initial, 288 pages = 18 MiB max:
// ~2 MiB Emscripten static/stack overhead + 16 MiB JS heap). Enforced directly by the WASM engine
// so cumulative string/array/TypedArray allocations cannot bypass QuickJS-NG's per-allocation malloc check.
const WASM_MEMORY_INITIAL_PAGES = 256;
const WASM_MEMORY_MAX_PAGES = 288;

type SyncVariant = Extract<Parameters<typeof newVariant>[0], { type: 'sync' }>;

/**
 * Runs one throwaway script through the same runtime/context path as a real request, so the one-time cost of a fresh
 * QuickJS WASM module (lazy WebAssembly compilation, first runtime and context, helper harness) is paid here instead of
 * inside the execution budget of the first real script, which would otherwise report a timeout for a script that has
 * hardly run. Best effort: a failed warm-up run never keeps the module from serving requests.
 */
function warmUpQuickJSModule(QuickJS: QuickJSWASMModule): void {
  try {
    runSingleInFreshContext(
      QuickJS,
      'function filter(event) { return { decision: "ignore", reason: "warm-up" }; }',
      '{"event_type":"warmup","data":{}}',
      EVENT_FILTER_LIMITS.default_timeout_ms,
    );
  } catch { /* the first real request warms the module instead */ }
}

function getQuickJSModule(): Promise<QuickJSWASMModule> {
  if (!modulePromise) {
    modulePromise = import('@jitl/quickjs-ng-wasmfile-release-sync').then(async mod => {
      const first = (mod as unknown as { default?: unknown }).default ?? mod;
      const baseVariant = ((first as { default?: SyncVariant }).default ?? first) as SyncVariant;
      const boundedVariant = newVariant(baseVariant, {
        wasmMemory: new WebAssembly.Memory({
          initial: WASM_MEMORY_INITIAL_PAGES,
          maximum: WASM_MEMORY_MAX_PAGES,
        }),
      });
      const QuickJS = await newQuickJSWASMModuleFromVariant(boundedVariant);
      warmUpQuickJSModule(QuickJS);
      return QuickJS;
    });
  }
  return modulePromise;
}

function clampTimeout(ms: number): number {
  if (!Number.isFinite(ms)) return EVENT_FILTER_LIMITS.default_timeout_ms;
  return Math.max(EVENT_FILTER_LIMITS.min_timeout_ms, Math.min(EVENT_FILTER_LIMITS.max_timeout_ms, Math.round(ms)));
}

/**
 * Starts the clock of one script run and returns whether the script has used up its limit. The limit counts the CPU
 * time of this worker thread: on a busy machine the thread can wait longer for a core than the limit allows, and wall
 * time would then report a timeout for a script that has hardly run. MAX_SCRIPT_WALL_MS still bounds the wall time.
 * Node.js before 22.19 cannot measure one thread, so there the limit stays wall time.
 */
export function startScriptClock(limitMs: number): () => boolean {
  const startedAt = performance.now();
  const cpuAtStart = process.threadCpuUsage?.();
  return () => {
    const wallMs = performance.now() - startedAt;
    // A thread cannot use more CPU time than wall time, so most checks end here without a system call.
    if (wallMs < limitMs) return false;
    if (!cpuAtStart || wallMs >= MAX_SCRIPT_WALL_MS) return true;
    const used = process.threadCpuUsage(cpuAtStart);
    return (used.user + used.system) / 1000 >= limitMs;
  };
}

function parseErrorLocation(stack: string | undefined, fileName = 'filter.js'): { line: number | null; column: number | null } {
  if (!stack) return { line: null, column: null };
  // QuickJS formats stack locations as `at ... (filter.js:3:10)` or `script.js:3`
  const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`${escaped}:(\\d+)(?::(\\d+))?`).exec(stack);
  if (!m) return { line: null, column: null };
  const line = Number(m[1]);
  const col = m[2] ? Number(m[2]) : null;
  return {
    line: Number.isSafeInteger(line) && line >= 1 ? line : null,
    column: col !== null && Number.isSafeInteger(col) && col >= 1 ? col : null,
  };
}

function classifyQuickJSError(
  dumped: unknown,
  timedOut: boolean,
): { error_code: EventFilterErrorCode; reason: string; line: number | null; column: number | null } {
  if (timedOut) {
    return {
      error_code: 'timeout',
      reason: 'Filter script exceeded execution time limit and was interrupted.',
      line: null,
      column: null,
    };
  }
  const obj = dumped && typeof dumped === 'object' ? (dumped as Record<string, unknown>) : null;
  const name = typeof obj?.name === 'string' ? obj.name : '';
  const message = typeof obj?.message === 'string'
    ? obj.message
    : typeof dumped === 'string'
      ? dumped
      : 'Script execution failed';
  const stack = typeof obj?.stack === 'string' ? obj.stack : undefined;
  const { line, column } = parseErrorLocation(stack);
  const fullText = `${name}: ${message}`;

  if (/interrupted/i.test(fullText)) {
    return {
      error_code: 'timeout',
      reason: 'Filter script exceeded execution time limit and was interrupted.',
      line,
      column,
    };
  }
  if (/out of memory|memory limit/i.test(fullText)) {
    return {
      error_code: 'memory_limit',
      reason: 'Filter script exceeded the 16 MiB memory limit.',
      line,
      column,
    };
  }
  if (/Maximum call stack size exceeded|stack overflow/i.test(fullText)) {
    return {
      error_code: 'memory_limit',
      reason: 'Filter script exceeded the 512 KiB call stack limit.',
      line,
      column,
    };
  }
  if (name === 'SyntaxError') {
    return {
      error_code: 'syntax_error',
      reason: `SyntaxError: ${message}`.slice(0, EVENT_FILTER_LIMITS.max_reason_chars),
      line,
      column,
    };
  }
  const formatted = (name ? `${name}: ${message}` : message).replace(/\s+/g, ' ').trim();
  return {
    error_code: 'runtime_error',
    reason: (formatted || 'Runtime error in filter script.').slice(0, EVENT_FILTER_LIMITS.max_reason_chars),
    line,
    column,
  };
}

function normalizeReturnPayload(
  rawJson: string,
  durationMs: number,
): EventFilterResult {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    return {
      decision: 'error',
      reason: 'filter() returned a non-JSON-serializable value.',
      tags: [],
      duration_ms: durationMs,
      error_code: 'invalid_return',
      line: null,
      column: null,
    };
  }
  if (typeof parsed.__invalid === 'string') {
    return {
      decision: 'error',
      reason: parsed.__invalid.slice(0, EVENT_FILTER_LIMITS.max_reason_chars),
      tags: [],
      duration_ms: durationMs,
      error_code: 'invalid_return',
      line: null,
      column: null,
    };
  }
  const decision = parsed.decision;
  if (typeof decision !== 'string' || !EVENT_FILTER_DECISION_SET.has(decision)) {
    return {
      decision: 'error',
      reason: `Invalid decision ${JSON.stringify(decision)}; expected one of ignore, match, unknown, error.`,
      tags: [],
      duration_ms: durationMs,
      error_code: 'invalid_return',
      line: null,
      column: null,
    };
  }
  if (typeof parsed.reason !== 'string' || !parsed.reason.trim()) {
    return {
      decision: 'error',
      reason: 'filter() return object requires a non-empty string field "reason".',
      tags: [],
      duration_ms: durationMs,
      error_code: 'invalid_return',
      line: null,
      column: null,
    };
  }
  const reason = parsed.reason.replace(/\s+/g, ' ').trim().slice(0, EVENT_FILTER_LIMITS.max_reason_chars);

  let tags: string[] = [];
  if (parsed.tags !== undefined) {
    if (!Array.isArray(parsed.tags)) {
      return {
        decision: 'error',
        reason: 'Optional field "tags" must be an array of non-empty strings.',
        tags: [],
        duration_ms: durationMs,
        error_code: 'invalid_return',
        line: null,
        column: null,
      };
    }
    const seen = new Set<string>();
    for (const item of parsed.tags) {
      if (typeof item !== 'string' || !item.trim()) {
        return {
          decision: 'error',
          reason: 'Every item in "tags" must be a non-empty string.',
          tags: [],
          duration_ms: durationMs,
          error_code: 'invalid_return',
          line: null,
          column: null,
        };
      }
      const clean = item.trim().slice(0, EVENT_FILTER_LIMITS.max_tag_chars);
      if (!seen.has(clean)) {
        seen.add(clean);
        tags.push(clean);
        if (tags.length >= EVENT_FILTER_LIMITS.max_tags) break;
      }
    }
  }

  return {
    decision: decision as EventFilterDecision,
    reason,
    tags,
    duration_ms: durationMs,
    ...(decision === 'error' ? { error_code: 'runtime_error' as EventFilterErrorCode, line: null, column: null } : {}),
  };
}

function runSingleInFreshContext(
  QuickJS: QuickJSWASMModule,
  script: string,
  eventJson: string | null,
  timeoutMs: number,
): { valid: boolean; result: EventFilterResult } {
  const startedAt = performance.now();
  const limitMs = clampTimeout(timeoutMs);
  const limitReached = startScriptClock(limitMs);
  let timedOut = false;

  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(EVENT_FILTER_LIMITS.memory_limit_bytes);
  runtime.setMaxStackSize(EVENT_FILTER_LIMITS.max_stack_bytes);
  runtime.setInterruptHandler(() => {
    if (limitReached()) {
      timedOut = true;
      return true;
    }
    return false;
  });

  const vm = runtime.newContext();
  try {
    // 1. Evaluate user script at filename "filter.js" so line/column numbers match user source 1-to-1.
    const scriptEval = vm.evalCode(script, 'filter.js');
    if (scriptEval.error) {
      const dumped = vm.dump(scriptEval.error);
      scriptEval.error.dispose();
      const classified = classifyQuickJSError(dumped, timedOut);
      return {
        valid: false,
        result: {
          decision: 'error',
          reason: classified.reason,
          tags: [],
          duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
          error_code: classified.error_code,
          line: classified.line,
          column: classified.column,
        },
      };
    }
    scriptEval.value.dispose();

    // 2. Locate `filter` binding (supports both `function filter(...) {}` and `const filter = (...) => {}`).
    const lookup = vm.evalCode('(typeof filter === "function" ? filter : undefined)', '<lookup>');
    if (lookup.error) {
      const dumped = vm.dump(lookup.error);
      lookup.error.dispose();
      const classified = classifyQuickJSError(dumped, timedOut);
      return {
        valid: false,
        result: {
          decision: 'error',
          reason: classified.reason,
          tags: [],
          duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
          error_code: classified.error_code,
          line: classified.line,
          column: classified.column,
        },
      };
    }
    const filterFn = lookup.value;
    if (vm.typeof(filterFn) !== 'function') {
      filterFn.dispose();
      return {
        valid: false,
        result: {
          decision: 'error',
          reason: 'Script must define a top-level function filter(event, helpers).',
          tags: [],
          duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
          error_code: 'missing_filter_function',
          line: null,
          column: null,
        },
      };
    }

    // Validation-only mode finishes here once syntax and `filter` function presence are verified.
    if (eventJson === null) {
      filterFn.dispose();
      return {
        valid: true,
        result: {
          decision: 'match',
          reason: 'valid',
          tags: [],
          duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
        },
      };
    }

    // 3. Evaluate pure helper harness and call `filter(frozenEvent, frozenHelpers)`.
    const harnessEval = vm.evalCode(HARNESS_CODE, '<helpers>');
    if (harnessEval.error) {
      const dumped = vm.dump(harnessEval.error);
      harnessEval.error.dispose();
      filterFn.dispose();
      const classified = classifyQuickJSError(dumped, timedOut);
      return {
        valid: false,
        result: {
          decision: 'error',
          reason: classified.reason,
          tags: [],
          duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
          error_code: classified.error_code,
          line: classified.line,
          column: classified.column,
        },
      };
    }

    const invokeFn = harnessEval.value;
    const eventJsonHandle = vm.newString(eventJson);
    const callRes = vm.callFunction(invokeFn, vm.undefined, filterFn, eventJsonHandle);
    eventJsonHandle.dispose();
    invokeFn.dispose();
    filterFn.dispose();

    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    if (callRes.error) {
      const dumped = vm.dump(callRes.error);
      callRes.error.dispose();
      const classified = classifyQuickJSError(dumped, timedOut);
      return {
        valid: true,
        result: {
          decision: 'error',
          reason: classified.reason,
          tags: [],
          duration_ms: durationMs,
          error_code: classified.error_code,
          line: classified.line,
          column: classified.column,
        },
      };
    }

    const outJson = vm.getString(callRes.value);
    callRes.value.dispose();
    return {
      valid: true,
      result: normalizeReturnPayload(outJson, durationMs),
    };
  } finally {
    try { vm.dispose(); } catch {}
    try { runtime.dispose(); } catch {}
  }
}

/**
 * Action script harness injected inside each isolated QuickJS context for `async function run(event, ctx)`.
 * Reuses the pure synchronous helpers, wraps host capability promises, tracks unhandled `{ ok: false }` API
 * results (when the script neither inspects `res.ok`/`res.error`/`res.status` nor escalates), and settles
 * state into a local controller object read by the worker loop.
 */
const ACTION_HARNESS_CODE = `
(function __lpCreateActionHarness() {
  function deepFreeze(obj, seen) {
    if (obj === null || typeof obj !== 'object') return obj;
    if (!seen) seen = new Set();
    if (seen.has(obj)) return obj;
    seen.add(obj);
    Object.freeze(obj);
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      deepFreeze(obj[keys[i]], seen);
    }
    return obj;
  }

  function glob(value, pattern, caseInsensitive) {
    if (typeof value !== 'string' || typeof pattern !== 'string') return false;
    const src = caseInsensitive ? value.toLowerCase() : value;
    const pat = (caseInsensitive ? pattern.toLowerCase() : pattern).trim();
    if (!pat) return false;
    if (pat === '*' || pat === '**') return true;
    const norm = pat.replace(/\\*{2,}/g, '*');
    let si = 0, pi = 0, starIdx = -1, matchIdx = 0;
    while (si < src.length) {
      if (pi < norm.length && (norm[pi] === '?' || norm[pi] === src[si])) {
        si++;
        pi++;
      } else if (pi < norm.length && norm[pi] === '*') {
        starIdx = pi;
        matchIdx = si;
        pi++;
      } else if (starIdx !== -1) {
        pi = starIdx + 1;
        matchIdx++;
        si = matchIdx;
      } else {
        return false;
      }
    }
    while (pi < norm.length && norm[pi] === '*') pi++;
    return pi === norm.length;
  }

  function pathGlob(filePath, pattern) {
    if (typeof filePath !== 'string' || typeof pattern !== 'string') return false;
    const p = filePath.replace(/^\\/+/, '').trim();
    const pat = pattern.replace(/^\\/+/, '').trim();
    if (!p || !pat) return false;
    if (pat === '**' || pat === '*') return true;
    if (pat.endsWith('/')) return p.startsWith(pat);
    if (!pat.includes('**') && pat.includes('/')) {
      const pSegs = pat.split('/');
      const fSegs = p.split('/');
      if (pSegs.length !== fSegs.length) return false;
      for (let i = 0; i < pSegs.length; i++) {
        if (!glob(fSegs[i], pSegs[i], false)) return false;
      }
      return true;
    }
    if (!pat.includes('/') && !pat.includes('**')) {
      const parts = p.split('/');
      const base = parts[parts.length - 1] || p;
      return glob(p, pat, false) || glob(base, pat, false);
    }
    const pSegs = pat.split('/');
    const fSegs = p.split('/');
    const memo = Object.create(null);
    function dp(fi, pi) {
      if (fi === fSegs.length && pi === pSegs.length) return true;
      if (pi === pSegs.length) return false;
      const key = fi * (pSegs.length + 1) + pi;
      if (key in memo) return memo[key];
      let ok = false;
      const seg = pSegs[pi];
      if (seg === '**') {
        ok = dp(fi, pi + 1) || (fi < fSegs.length && dp(fi + 1, pi));
      } else if (fi < fSegs.length && glob(fSegs[fi], seg, false)) {
        ok = dp(fi + 1, pi + 1);
      }
      memo[key] = ok;
      return ok;
    }
    return dp(0, 0);
  }

  function arr(value) { return Array.isArray(value) ? value : []; }
  function str(value) { return typeof value === 'string' ? value.trim() : ''; }
  function lower(value) { return typeof value === 'string' ? value.trim().toLowerCase() : ''; }

  function anyPathMatch(paths, patterns) {
    const list = arr(paths);
    const pats = Array.isArray(patterns) ? patterns : (typeof patterns === 'string' ? [patterns] : []);
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (typeof item !== 'string') continue;
      for (let j = 0; j < pats.length; j++) {
        if (typeof pats[j] === 'string' && pathGlob(item, pats[j])) return true;
      }
    }
    return false;
  }

  function hasLabel(labels, name) {
    const target = lower(name);
    if (!target) return false;
    const list = arr(labels);
    for (let i = 0; i < list.length; i++) {
      if (lower(list[i]) === target) return true;
    }
    return false;
  }

  function hasAnyLabel(labels, names) {
    const targets = arr(names);
    for (let i = 0; i < targets.length; i++) {
      if (hasLabel(labels, targets[i])) return true;
    }
    return false;
  }

  function includesAny(text, keywords) {
    const hay = lower(text);
    if (!hay) return false;
    const list = Array.isArray(keywords) ? keywords : (typeof keywords === 'string' ? [keywords] : []);
    for (let i = 0; i < list.length; i++) {
      const kw = lower(list[i]);
      if (kw && hay.includes(kw)) return true;
    }
    return false;
  }

  const helpers = Object.freeze({
    glob, pathGlob, anyPathMatch, hasLabel, hasAnyLabel, includesAny, lower, str, arr,
  });

  return function __lpStartAction(runFn, eventJson, ruleJson, hostCall, logCall) {
    const event = deepFreeze(JSON.parse(eventJson));
    const rule = deepFreeze(JSON.parse(ruleJson));
    const apiErrors = [];
    const state = {
      settled: false,
      resultJson: null,
      errorJson: null,
    };

    function trackApiResult(op, rawJson) {
      let parsed;
      try {
        parsed = JSON.parse(rawJson);
      } catch (e) {
        parsed = { ok: false, error: 'host_parse_error', detail: 'Host returned invalid JSON.' };
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return parsed;
      }
      if (parsed.ok === false) {
        const entry = {
          op,
          error: typeof parsed.error === 'string' ? parsed.error : 'api_error',
          status: typeof parsed.status === 'number' ? parsed.status : null,
          detail: typeof parsed.detail === 'string' ? parsed.detail : '',
          inspected: false,
        };
        apiErrors.push(entry);
        const tracked = {};
        const keys = Object.keys(parsed);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          if (k === 'ok' || k === 'error' || k === 'status') {
            const val = parsed[k];
            Object.defineProperty(tracked, k, {
              enumerable: true,
              configurable: false,
              get() {
                entry.inspected = true;
                return val;
              },
            });
          } else {
            tracked[k] = parsed[k];
          }
        }
        return Object.freeze(tracked);
      }
      return parsed;
    }

    function callHost(op, payload) {
      let serialized;
      try {
        serialized = JSON.stringify(payload === undefined ? {} : payload);
      } catch (e) {
        return Promise.resolve(trackApiResult(op, JSON.stringify({
          ok: false,
          error: 'invalid_arguments',
          detail: 'Host call arguments must be JSON-serializable.',
        })));
      }
      return Promise.resolve(hostCall(op, serialized)).then(rawJson => trackApiResult(op, rawJson));
    }

    const ctx = Object.freeze({
      helpers,
      rule,
      github: Object.freeze({
        read(method, path) {
          if (path === undefined && typeof method === 'string' && method.startsWith('/')) {
            return callHost('github.read', { method: 'GET', path: method });
          }
          return callHost('github.read', { method, path });
        },
        graphql(query, variables) {
          if (query && typeof query === 'object' && !Array.isArray(query) && variables === undefined) {
            return callHost('github.graphql', { query: query.query, variables: query.variables });
          }
          return callHost('github.graphql', { query, variables });
        },
        write(args) {
          return callHost('github.write', args);
        },
      }),
      workflow: Object.freeze({
        dispatch(args) {
          return callHost('workflow.dispatch', args);
        },
      }),
      board: Object.freeze({
        write(args) {
          return callHost('board.write', args);
        },
      }),
      log(level, message, meta) {
        let metaJson = '';
        if (meta !== undefined) {
          try { metaJson = JSON.stringify(meta); } catch (_) { metaJson = ''; }
        }
        logCall(String(level || 'info'), String(message === undefined ? '' : message), metaJson);
      },
    });

    function extractError(err) {
      if (err && typeof err === 'object') {
        return JSON.stringify({
          name: typeof err.name === 'string' ? err.name : 'Error',
          message: typeof err.message === 'string' ? err.message : String(err),
          stack: typeof err.stack === 'string' ? err.stack : '',
        });
      }
      return JSON.stringify({ name: 'Error', message: String(err), stack: '' });
    }

    function finalizeReturn(raw) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return JSON.stringify({ __invalid: 'run(event, ctx) must return an object { outcome: "done"|"skip"|"escalate", ... }.' });
      }
      const outcome = raw.outcome;
      if (outcome !== 'done' && outcome !== 'skip' && outcome !== 'escalate') {
        return JSON.stringify({ __invalid: 'Invalid outcome ' + JSON.stringify(outcome) + '; expected "done", "skip", or "escalate".' });
      }
      if (outcome !== 'escalate') {
        for (let i = 0; i < apiErrors.length; i++) {
          if (!apiErrors[i].inspected) {
            const e = apiErrors[i];
            return JSON.stringify({
              __unhandled_api_error: true,
              op: e.op,
              error: e.error,
              status: e.status,
              detail: e.detail,
            });
          }
        }
      }
      try {
        return JSON.stringify({
          __ok: true,
          outcome,
          summary: raw.summary,
          reason: raw.reason,
          data: raw.data,
          hints: raw.hints,
          extra_keys: Object.keys(raw).filter(k => !['outcome', 'summary', 'reason', 'data', 'hints'].includes(k)),
        });
      } catch (_) {
        return JSON.stringify({ __invalid: 'run(event, ctx) returned a non-JSON-serializable value.' });
      }
    }

    try {
      const ret = runFn(event, ctx);
      if (ret !== null && (typeof ret === 'object' || typeof ret === 'function') && typeof ret.then === 'function') {
        ret.then(
          val => {
            state.settled = true;
            state.resultJson = finalizeReturn(val);
          },
          err => {
            state.settled = true;
            state.errorJson = extractError(err);
          },
        );
      } else {
        state.settled = true;
        state.resultJson = finalizeReturn(ret);
      }
    } catch (err) {
      state.settled = true;
      state.errorJson = extractError(err);
    }

    return Object.freeze({
      isSettled() { return state.settled; },
      resultJson() { return state.resultJson || ''; },
      errorJson() { return state.errorJson || ''; },
    });
  };
})();
`;

function classifyActionError(
  dumped: unknown,
  cpuTimedOut: boolean,
  wallTimedOut: boolean,
): { error_code: AutomationScriptErrorCode; reason: string; line: number | null; column: number | null; stack: string | null } {
  if (wallTimedOut) {
    return {
      error_code: 'wall_timeout',
      reason: 'Automation script exceeded total wall time limit (30 s) and was terminated.',
      line: null,
      column: null,
      stack: null,
    };
  }
  if (cpuTimedOut) {
    return {
      error_code: 'timeout',
      reason: 'Automation script exceeded CPU execution limit (500 ms) and was interrupted.',
      line: null,
      column: null,
      stack: null,
    };
  }
  const obj = dumped && typeof dumped === 'object' ? (dumped as Record<string, unknown>) : null;
  const name = typeof obj?.name === 'string' ? obj.name : '';
  const message = typeof obj?.message === 'string'
    ? obj.message
    : typeof dumped === 'string'
      ? dumped
      : 'Automation script execution failed';
  const stack = typeof obj?.stack === 'string' && obj.stack.trim() ? obj.stack.trim().slice(0, 2000) : null;
  const { line, column } = parseErrorLocation(stack ?? undefined, 'script.js');
  const fullText = `${name}: ${message}`;

  if (/interrupted/i.test(fullText)) {
    return {
      error_code: 'timeout',
      reason: 'Automation script exceeded CPU execution limit and was interrupted.',
      line,
      column,
      stack,
    };
  }
  if (/out of memory|memory limit/i.test(fullText)) {
    return {
      error_code: 'memory_limit',
      reason: 'Automation script exceeded the 16 MiB memory limit.',
      line,
      column,
      stack,
    };
  }
  if (/Maximum call stack size exceeded|stack overflow/i.test(fullText)) {
    return {
      error_code: 'memory_limit',
      reason: 'Automation script exceeded the 512 KiB call stack limit.',
      line,
      column,
      stack,
    };
  }
  if (name === 'SyntaxError') {
    return {
      error_code: 'syntax_error',
      reason: `SyntaxError: ${message}`.slice(0, AUTOMATION_SCRIPT_LIMITS.max_reason_chars),
      line,
      column,
      stack,
    };
  }
  const formatted = (name ? `${name}: ${message}` : message).replace(/\s+/g, ' ').trim();
  return {
    error_code: 'runtime_error',
    reason: (formatted || 'Runtime error in automation script.').slice(0, AUTOMATION_SCRIPT_LIMITS.max_reason_chars),
    line,
    column,
    stack,
  };
}

function normalizeActionReturnPayload(
  rawJson: string,
  durationMs: number,
  logs: AutomationScriptLogEntry[],
  readsCount: number,
  writesCount: number,
  reqId: number,
): SandboxRunActionResponse {
  const errResp = (error_code: AutomationScriptErrorCode, reason: string): SandboxRunActionResponse => ({
    id: reqId,
    kind: 'run_action',
    ok: false,
    outcome: 'error',
    reason: reason.slice(0, AUTOMATION_SCRIPT_LIMITS.max_reason_chars),
    error_code,
    line: null,
    column: null,
    stack: null,
    duration_ms: durationMs,
    logs,
    reads_count: readsCount,
    writes_count: writesCount,
  });

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    return errResp('invalid_return', 'run(event, ctx) returned a non-JSON-serializable value.');
  }
  if (typeof parsed.__invalid === 'string') {
    return errResp('invalid_return', parsed.__invalid);
  }
  if (parsed.__unhandled_api_error === true) {
    const op = String(parsed.op || 'host');
    const err = String(parsed.error || 'api_error');
    const status = parsed.status != null ? ` (HTTP ${parsed.status})` : '';
    const detail = typeof parsed.detail === 'string' && parsed.detail ? `: ${parsed.detail}` : '';
    return errResp('unhandled_api_error', `Unhandled host API error from ${op}: ${err}${status}${detail}`);
  }
  if (Array.isArray(parsed.extra_keys) && parsed.extra_keys.length > 0) {
    return errResp('invalid_return', `Unexpected field(s) in return object: ${parsed.extra_keys.join(', ')}.`);
  }
  const outcome = parsed.outcome;
  if (typeof outcome !== 'string' || !AUTOMATION_SCRIPT_OUTCOME_SET.has(outcome)) {
    return errResp('invalid_return', `Invalid outcome ${JSON.stringify(outcome)}; expected done, skip, or escalate.`);
  }
  if (outcome === 'done') {
    if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) {
      return errResp('invalid_return', 'outcome="done" requires a non-empty string field "summary".');
    }
    if (parsed.reason !== undefined || parsed.hints !== undefined) {
      return errResp('invalid_return', 'outcome="done" accepts only { outcome, summary, data? }.');
    }
    let dataJson: string | null = null;
    if (parsed.data !== undefined) {
      dataJson = JSON.stringify(parsed.data);
      if (Buffer.byteLength(dataJson, 'utf8') > AUTOMATION_SCRIPT_LIMITS.max_data_bytes) {
        return errResp('invalid_return', `outcome="done" data exceeds ${AUTOMATION_SCRIPT_LIMITS.max_data_bytes} bytes.`);
      }
    }
    return {
      id: reqId,
      kind: 'run_action',
      ok: true,
      outcome: 'done',
      summary: parsed.summary.replace(/\s+/g, ' ').trim().slice(0, AUTOMATION_SCRIPT_LIMITS.max_reason_chars),
      data_json: dataJson,
      duration_ms: durationMs,
      logs,
      reads_count: readsCount,
      writes_count: writesCount,
    };
  }
  if (outcome === 'skip') {
    if (typeof parsed.reason !== 'string' || !parsed.reason.trim()) {
      return errResp('invalid_return', 'outcome="skip" requires a non-empty string field "reason".');
    }
    if (parsed.summary !== undefined || parsed.data !== undefined || parsed.hints !== undefined) {
      return errResp('invalid_return', 'outcome="skip" accepts only { outcome, reason }.');
    }
    return {
      id: reqId,
      kind: 'run_action',
      ok: true,
      outcome: 'skip',
      reason: parsed.reason.replace(/\s+/g, ' ').trim().slice(0, AUTOMATION_SCRIPT_LIMITS.max_reason_chars),
      duration_ms: durationMs,
      logs,
      reads_count: readsCount,
      writes_count: writesCount,
    };
  }
  // escalate
  if (typeof parsed.reason !== 'string' || !parsed.reason.trim()) {
    return errResp('invalid_return', 'outcome="escalate" requires a non-empty string field "reason".');
  }
  if (parsed.summary !== undefined || parsed.data !== undefined) {
    return errResp('invalid_return', 'outcome="escalate" accepts only { outcome, reason, hints? }.');
  }
  let hintsJson: string | null = null;
  if (parsed.hints !== undefined) {
    hintsJson = JSON.stringify(parsed.hints);
    if (Buffer.byteLength(hintsJson, 'utf8') > AUTOMATION_SCRIPT_LIMITS.max_hints_bytes) {
      return errResp('invalid_return', `outcome="escalate" hints exceed ${AUTOMATION_SCRIPT_LIMITS.max_hints_bytes} bytes.`);
    }
  }
  return {
    id: reqId,
    kind: 'run_action',
    ok: true,
    outcome: 'escalate',
    reason: parsed.reason.replace(/\s+/g, ' ').trim().slice(0, AUTOMATION_SCRIPT_LIMITS.max_reason_chars),
    hints_json: hintsJson,
    duration_ms: durationMs,
    logs,
    reads_count: readsCount,
    writes_count: writesCount,
  };
}

function validateActionInFreshContext(
  QuickJS: QuickJSWASMModule,
  script: string,
  timeoutMs: number,
): SandboxValidateActionResponse {
  const limitMs = Math.max(50, Math.min(500, Math.round(timeoutMs || 200)));
  const limitReached = startScriptClock(limitMs);
  let timedOut = false;

  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(AUTOMATION_SCRIPT_LIMITS.memory_limit_bytes);
  runtime.setMaxStackSize(AUTOMATION_SCRIPT_LIMITS.max_stack_bytes);
  runtime.setInterruptHandler(() => {
    if (limitReached()) {
      timedOut = true;
      return true;
    }
    return false;
  });

  const vm = runtime.newContext();
  try {
    const stripEval = vm.evalCode('delete globalThis.eval;', '<lockdown>');
    if (stripEval.error) stripEval.error.dispose();
    else stripEval.value.dispose();

    const scriptEval = vm.evalCode(script, 'script.js');
    if (scriptEval.error) {
      const dumped = vm.dump(scriptEval.error);
      scriptEval.error.dispose();
      const classified = classifyActionError(dumped, timedOut, false);
      return {
        id: 0,
        kind: 'validate_action',
        valid: false,
        error_code: classified.error_code,
        reason: classified.reason,
        line: classified.line,
        column: classified.column,
      };
    }
    scriptEval.value.dispose();

    const lookup = vm.evalCode('(typeof run === "function" ? run : undefined)', '<lookup>');
    if (lookup.error) {
      const dumped = vm.dump(lookup.error);
      lookup.error.dispose();
      const classified = classifyActionError(dumped, timedOut, false);
      return {
        id: 0,
        kind: 'validate_action',
        valid: false,
        error_code: classified.error_code,
        reason: classified.reason,
        line: classified.line,
        column: classified.column,
      };
    }
    const runFn = lookup.value;
    const isFn = vm.typeof(runFn) === 'function';
    runFn.dispose();
    if (!isFn) {
      return {
        id: 0,
        kind: 'validate_action',
        valid: false,
        error_code: 'missing_run_function',
        reason: 'Automation script must define a top-level async function run(event, ctx).',
        line: null,
        column: null,
      };
    }
    return { id: 0, kind: 'validate_action', valid: true };
  } finally {
    try { vm.dispose(); } catch {}
    try { runtime.dispose(); } catch {}
  }
}

const activeHostWaiters = new Map<number, (reply: SandboxHostReplyMessage) => void>();

async function runActionInFreshContext(
  QuickJS: QuickJSWASMModule,
  req: SandboxRunActionRequest,
): Promise<SandboxRunActionResponse> {
  const wallStartedAt = performance.now();
  const maxCpuMs = Math.max(20, Math.min(AUTOMATION_SCRIPT_LIMITS.max_cpu_ms, Math.round(req.max_cpu_ms || AUTOMATION_SCRIPT_LIMITS.max_cpu_ms)));
  const maxWallMs = Math.max(100, Math.min(AUTOMATION_SCRIPT_LIMITS.max_wall_ms, Math.round(req.max_wall_ms || AUTOMATION_SCRIPT_LIMITS.max_wall_ms)));
  const maxReads = Math.max(0, Math.min(AUTOMATION_SCRIPT_LIMITS.max_github_reads, Math.round(req.max_github_reads ?? AUTOMATION_SCRIPT_LIMITS.max_github_reads)));
  const maxWrites = Math.max(0, Math.min(AUTOMATION_SCRIPT_LIMITS.max_writes, Math.round(req.max_writes ?? AUTOMATION_SCRIPT_LIMITS.max_writes)));
  const maxLogs = Math.max(0, Math.min(AUTOMATION_SCRIPT_LIMITS.max_logs, Math.round(req.max_logs ?? AUTOMATION_SCRIPT_LIMITS.max_logs)));
  const wallDeadline = wallStartedAt + maxWallMs;

  let cumulativeCpuMs = 0;
  let sliceWallStart = 0;
  let sliceCpuStart: NodeJS.CpuUsage | null = null;
  let inJsSlice = false;
  let cpuTimedOut = false;
  let wallTimedOut = false;

  const beginJsSlice = () => {
    inJsSlice = true;
    sliceWallStart = performance.now();
    sliceCpuStart = process.threadCpuUsage?.() ?? null;
  };
  const endJsSlice = () => {
    if (!inJsSlice) return;
    inJsSlice = false;
    if (sliceCpuStart && process.threadCpuUsage) {
      const used = process.threadCpuUsage(sliceCpuStart);
      cumulativeCpuMs += (used.user + used.system) / 1000;
    } else {
      cumulativeCpuMs += Math.max(0, performance.now() - sliceWallStart);
    }
    sliceCpuStart = null;
  };
  const currentJsCpuMs = () => {
    if (!inJsSlice) return cumulativeCpuMs;
    if (sliceCpuStart && process.threadCpuUsage) {
      const used = process.threadCpuUsage(sliceCpuStart);
      return cumulativeCpuMs + (used.user + used.system) / 1000;
    }
    return cumulativeCpuMs + Math.max(0, performance.now() - sliceWallStart);
  };

  const logs: AutomationScriptLogEntry[] = [];
  let readsCount = 0;
  let writesCount = 0;
  let nextCallId = 1;
  const pendingCalls = new Map<number, ReturnType<ReturnType<QuickJSWASMModule['newRuntime']>['newContext']>['newPromise'] extends () => infer P ? P : never>();
  const replyQueue: SandboxHostReplyMessage[] = [];
  let notifyReply: (() => void) | null = null;

  const onReply = (msg: SandboxHostReplyMessage) => {
    replyQueue.push(msg);
    if (notifyReply) {
      const wake = notifyReply;
      notifyReply = null;
      wake();
    }
  };
  activeHostWaiters.set(req.id, onReply);

  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(AUTOMATION_SCRIPT_LIMITS.memory_limit_bytes);
  runtime.setMaxStackSize(AUTOMATION_SCRIPT_LIMITS.max_stack_bytes);
  runtime.setInterruptHandler(() => {
    const now = performance.now();
    if (now >= wallDeadline) {
      wallTimedOut = true;
      return true;
    }
    if (currentJsCpuMs() >= maxCpuMs || (inJsSlice && now - sliceWallStart >= Math.max(2_000, maxCpuMs * 4))) {
      cpuTimedOut = true;
      return true;
    }
    return false;
  });

  const vm = runtime.newContext();
  const buildErrorResponse = (
    error_code: AutomationScriptErrorCode,
    reason: string,
    line: number | null = null,
    column: number | null = null,
    stack: string | null = null,
  ): SandboxRunActionResponse => ({
    id: req.id,
    kind: 'run_action',
    ok: false,
    outcome: 'error',
    reason: reason.slice(0, AUTOMATION_SCRIPT_LIMITS.max_reason_chars),
    error_code,
    line,
    column,
    stack,
    duration_ms: Math.max(0, Math.round(performance.now() - wallStartedAt)),
    logs,
    reads_count: readsCount,
    writes_count: writesCount,
  });

  try {
    beginJsSlice();
    const stripEval = vm.evalCode('delete globalThis.eval;', '<lockdown>');
    if (stripEval.error) stripEval.error.dispose();
    else stripEval.value.dispose();

    const scriptEval = vm.evalCode(req.script, 'script.js');
    endJsSlice();
    if (scriptEval.error) {
      const dumped = vm.dump(scriptEval.error);
      scriptEval.error.dispose();
      const classified = classifyActionError(dumped, cpuTimedOut, wallTimedOut);
      return buildErrorResponse(classified.error_code, classified.reason, classified.line, classified.column, classified.stack);
    }
    scriptEval.value.dispose();

    beginJsSlice();
    const lookup = vm.evalCode('(typeof run === "function" ? run : undefined)', '<lookup>');
    endJsSlice();
    if (lookup.error) {
      const dumped = vm.dump(lookup.error);
      lookup.error.dispose();
      const classified = classifyActionError(dumped, cpuTimedOut, wallTimedOut);
      return buildErrorResponse(classified.error_code, classified.reason, classified.line, classified.column, classified.stack);
    }
    const runFn = lookup.value;
    if (vm.typeof(runFn) !== 'function') {
      runFn.dispose();
      return buildErrorResponse('missing_run_function', 'Automation script must define a top-level async function run(event, ctx).');
    }

    beginJsSlice();
    const harnessEval = vm.evalCode(ACTION_HARNESS_CODE, '<action-harness>');
    endJsSlice();
    if (harnessEval.error) {
      const dumped = vm.dump(harnessEval.error);
      harnessEval.error.dispose();
      runFn.dispose();
      const classified = classifyActionError(dumped, cpuTimedOut, wallTimedOut);
      return buildErrorResponse(classified.error_code, classified.reason, classified.line, classified.column, classified.stack);
    }
    const startActionFn = harnessEval.value;

    const hostCallFn = vm.newFunction('__lpHostCall', (opH, payloadH) => {
      const op = vm.getString(opH) as SandboxHostCallMessage['op'];
      const payloadJson = vm.getString(payloadH);
      if (op === 'github.read' || op === 'github.graphql') {
        if (readsCount >= maxReads) {
          return vm.newString(JSON.stringify({
            ok: false,
            status: 429,
            error: 'read_limit_exceeded',
            detail: `Exceeded maximum ${maxReads} GitHub read calls (ctx.github.read / ctx.github.graphql) per script run.`,
          }));
        }
        readsCount++;
      } else if (op === 'github.write' || op === 'workflow.dispatch' || op === 'board.write') {
        if (writesCount >= maxWrites) {
          return vm.newString(JSON.stringify({
            ok: false,
            status: 429,
            error: 'write_limit_exceeded',
            detail: `Exceeded maximum ${maxWrites} combined write calls per script run.`,
          }));
        }
        writesCount++;
      } else {
        return vm.newString(JSON.stringify({
          ok: false,
          status: 400,
          error: 'unsupported_host_op',
          detail: `Unsupported host capability operation: ${String(op)}`,
        }));
      }

      const deferred = vm.newPromise();
      const callId = nextCallId++;
      pendingCalls.set(callId, deferred);
      parentPort!.postMessage({
        id: req.id,
        kind: 'host_call',
        call_id: callId,
        op,
        payload_json: payloadJson,
      } satisfies SandboxHostCallMessage);
      return deferred.handle;
    });

    const logCallFn = vm.newFunction('__lpLogCall', (levelH, msgH, metaH) => {
      if (logs.length >= maxLogs) return vm.undefined;
      const rawLevel = vm.getString(levelH).toLowerCase();
      const level: AutomationScriptLogLevel =
        rawLevel === 'debug' || rawLevel === 'info' || rawLevel === 'warn' || rawLevel === 'error'
          ? rawLevel
          : 'info';
      const message = vm.getString(msgH).slice(0, AUTOMATION_SCRIPT_LIMITS.max_log_message_chars);
      const rawMeta = vm.getString(metaH);
      let meta: Record<string, unknown> | undefined;
      if (rawMeta && rawMeta.length <= 2048) {
        try {
          const parsedMeta = JSON.parse(rawMeta);
          if (parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) {
            meta = parsedMeta as Record<string, unknown>;
          }
        } catch { /* ignore invalid meta */ }
      }
      logs.push(meta ? { level, message, meta } : { level, message });
      return vm.undefined;
    });

    const eventH = vm.newString(req.event_json);
    const ruleH = vm.newString(req.rule_json);
    beginJsSlice();
    const startRes = vm.callFunction(startActionFn, vm.undefined, runFn, eventH, ruleH, hostCallFn, logCallFn);
    endJsSlice();
    eventH.dispose();
    ruleH.dispose();
    hostCallFn.dispose();
    logCallFn.dispose();
    startActionFn.dispose();
    runFn.dispose();

    if (startRes.error) {
      const dumped = vm.dump(startRes.error);
      startRes.error.dispose();
      const classified = classifyActionError(dumped, cpuTimedOut, wallTimedOut);
      return buildErrorResponse(classified.error_code, classified.reason, classified.line, classified.column, classified.stack);
    }

    const controller = startRes.value;
    const callControllerBool = (method: string): boolean => {
      const fnH = vm.getProp(controller, method);
      const r = vm.callFunction(fnH, controller);
      fnH.dispose();
      if (r.error) {
        r.error.dispose();
        return true;
      }
      const val = Boolean(vm.dump(r.value));
      r.value.dispose();
      return val;
    };
    const callControllerString = (method: string): string => {
      const fnH = vm.getProp(controller, method);
      const r = vm.callFunction(fnH, controller);
      fnH.dispose();
      if (r.error) {
        r.error.dispose();
        return '';
      }
      const val = vm.getString(r.value);
      r.value.dispose();
      return val;
    };

    const drainJobs = (): SandboxRunActionResponse | null => {
      beginJsSlice();
      try {
        for (;;) {
          const pending = runtime.executePendingJobs();
          if (pending.error) {
            const dumped = vm.dump(pending.error);
            pending.error.dispose();
            const classified = classifyActionError(dumped, cpuTimedOut, wallTimedOut);
            return buildErrorResponse(classified.error_code, classified.reason, classified.line, classified.column, classified.stack);
          }
          if (pending.value === 0) break;
        }
      } finally {
        endJsSlice();
      }
      if (wallTimedOut) return buildErrorResponse('wall_timeout', 'Automation script exceeded total wall time limit (30 s) and was terminated.');
      if (cpuTimedOut) return buildErrorResponse('timeout', 'Automation script exceeded CPU execution limit (500 ms) and was interrupted.');
      return null;
    };

    try {
      const initialDrainErr = drainJobs();
      if (initialDrainErr) return initialDrainErr;

      while (!callControllerBool('isSettled')) {
        if (wallTimedOut || performance.now() >= wallDeadline) {
          wallTimedOut = true;
          return buildErrorResponse('wall_timeout', 'Automation script exceeded total wall time limit (30 s) and was terminated.');
        }
        if (cpuTimedOut) {
          return buildErrorResponse('timeout', 'Automation script exceeded CPU execution limit (500 ms) and was interrupted.');
        }
        if (pendingCalls.size === 0 && replyQueue.length === 0) {
          return buildErrorResponse('unresolved_promise', 'run(event, ctx) returned an unresolved Promise with no pending host calls.');
        }
        if (replyQueue.length === 0) {
          const remainingMs = Math.max(1, Math.floor(wallDeadline - performance.now()));
          await new Promise<void>(resolve => {
            const timer = setTimeout(() => {
              notifyReply = null;
              wallTimedOut = true;
              resolve();
            }, remainingMs);
            notifyReply = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          if (wallTimedOut) {
            return buildErrorResponse('wall_timeout', 'Automation script exceeded total wall time limit (30 s) and was terminated.');
          }
        }
        while (replyQueue.length > 0) {
          const reply = replyQueue.shift()!;
          const deferred = pendingCalls.get(reply.call_id);
          if (!deferred) continue;
          pendingCalls.delete(reply.call_id);
          const resH = vm.newString(reply.result_json);
          deferred.resolve(resH);
          resH.dispose();
          deferred.dispose();
        }
        const drainErr = drainJobs();
        if (drainErr) return drainErr;
      }

      const errJson = callControllerString('errorJson');
      if (errJson) {
        let errObj: unknown = errJson;
        try { errObj = JSON.parse(errJson); } catch { /* keep string */ }
        const classified = classifyActionError(errObj, cpuTimedOut, wallTimedOut);
        return buildErrorResponse(classified.error_code, classified.reason, classified.line, classified.column, classified.stack);
      }

      const resultJson = callControllerString('resultJson');
      const durationMs = Math.max(0, Math.round(performance.now() - wallStartedAt));
      return normalizeActionReturnPayload(resultJson, durationMs, logs, readsCount, writesCount, req.id);
    } finally {
      controller.dispose();
    }
  } finally {
    activeHostWaiters.delete(req.id);
    for (const deferred of pendingCalls.values()) {
      try { deferred.dispose(); } catch {}
    }
    pendingCalls.clear();
    try { vm.dispose(); } catch {}
    try { runtime.dispose(); } catch {}
  }
}

async function handleRequest(req: SandboxWorkerRequest): Promise<SandboxWorkerResponse | null> {
  if (req.kind === 'host_reply') {
    activeHostWaiters.get(req.id)?.(req);
    return null;
  }
  const QuickJS = await getQuickJSModule();
  if (req.kind === 'validate') {
    const checked = runSingleInFreshContext(QuickJS, req.script, null, req.timeout_ms);
    if (checked.valid) {
      return { id: req.id, kind: 'validate', valid: true };
    }
    return {
      id: req.id,
      kind: 'validate',
      valid: false,
      error_code: checked.result.error_code ?? 'syntax_error',
      reason: checked.result.reason,
      line: checked.result.line ?? null,
      column: checked.result.column ?? null,
    };
  }

  if (req.kind === 'validate_action') {
    const checked = validateActionInFreshContext(QuickJS, req.script, req.timeout_ms);
    return { ...checked, id: req.id };
  }

  if (req.kind === 'run_action') {
    return runActionInFreshContext(QuickJS, req);
  }

  if (req.kind === 'evaluate') {
    const out = runSingleInFreshContext(QuickJS, req.script, req.event_json, req.timeout_ms);
    return { id: req.id, kind: 'evaluate', result: out.result };
  }

  // Batch dry-run: each event still receives its own brand-new QuickJSRuntime & QuickJSContext.
  const results: EventFilterResult[] = [];
  const budgetDeadline = Date.now() + Math.max(200, req.total_budget_ms);
  let truncatedByBudget = false;
  for (const eventJson of req.event_jsons) {
    if (Date.now() >= budgetDeadline) {
      truncatedByBudget = true;
      break;
    }
    const out = runSingleInFreshContext(QuickJS, req.script, eventJson, req.timeout_ms);
    results.push(out.result);
  }
  return {
    id: req.id,
    kind: 'dry_run',
    truncated_by_budget: truncatedByBudget,
    results,
  };
}

if (!isMainThread && parentPort) {
  parentPort.on('message', (req: SandboxWorkerRequest) => {
    void handleRequest(req).then(
      response => {
        if (response) parentPort!.postMessage(response);
      },
      error => {
        if (req.kind === 'host_reply') return;
        const message = error instanceof Error ? error.message : 'QuickJS sandbox worker error';
        if (req.kind === 'validate') {
          parentPort!.postMessage({
            id: req.id,
            kind: 'validate',
            valid: false,
            error_code: 'sandbox_error',
            reason: message.slice(0, EVENT_FILTER_LIMITS.max_reason_chars),
            line: null,
            column: null,
          } satisfies SandboxValidateResponse);
        } else if (req.kind === 'validate_action') {
          parentPort!.postMessage({
            id: req.id,
            kind: 'validate_action',
            valid: false,
            error_code: 'sandbox_error',
            reason: message.slice(0, AUTOMATION_SCRIPT_LIMITS.max_reason_chars),
            line: null,
            column: null,
          } satisfies SandboxValidateActionResponse);
        } else if (req.kind === 'run_action') {
          parentPort!.postMessage({
            id: req.id,
            kind: 'run_action',
            ok: false,
            outcome: 'error',
            reason: message.slice(0, AUTOMATION_SCRIPT_LIMITS.max_reason_chars),
            error_code: 'sandbox_error',
            line: null,
            column: null,
            stack: null,
            duration_ms: 0,
            logs: [],
            reads_count: 0,
            writes_count: 0,
          } satisfies SandboxRunActionResponse);
        } else if (req.kind === 'evaluate') {
          parentPort!.postMessage({
            id: req.id,
            kind: 'evaluate',
            result: {
              decision: 'error',
              reason: message.slice(0, EVENT_FILTER_LIMITS.max_reason_chars),
              tags: [],
              duration_ms: 0,
              error_code: 'sandbox_error',
              line: null,
              column: null,
            },
          } satisfies SandboxEvaluateResponse);
        } else {
          parentPort!.postMessage({
            id: req.id,
            kind: 'dry_run',
            truncated_by_budget: true,
            results: [],
          } satisfies SandboxDryRunResponse);
        }
      },
    );
  });
}
