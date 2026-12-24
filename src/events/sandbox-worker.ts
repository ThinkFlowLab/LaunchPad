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

export type SandboxWorkerRequest =
  | SandboxValidateRequest
  | SandboxEvaluateRequest
  | SandboxDryRunRequest;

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

export type SandboxWorkerResponse =
  | SandboxValidateResponse
  | SandboxEvaluateResponse
  | SandboxDryRunResponse;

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

function getQuickJSModule(): Promise<QuickJSWASMModule> {
  if (!modulePromise) {
    modulePromise = import('@jitl/quickjs-ng-wasmfile-release-sync').then(mod => {
      const first = (mod as unknown as { default?: unknown }).default ?? mod;
      const baseVariant = ((first as { default?: SyncVariant }).default ?? first) as SyncVariant;
      const boundedVariant = newVariant(baseVariant, {
        wasmMemory: new WebAssembly.Memory({
          initial: WASM_MEMORY_INITIAL_PAGES,
          maximum: WASM_MEMORY_MAX_PAGES,
        }),
      });
      return newQuickJSWASMModuleFromVariant(boundedVariant);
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

function parseErrorLocation(stack: string | undefined): { line: number | null; column: number | null } {
  if (!stack) return { line: null, column: null };
  // QuickJS formats stack locations as `at ... (filter.js:3:10)` or `filter.js:3`
  const m = /filter\.js:(\d+)(?::(\d+))?/.exec(stack);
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

async function handleRequest(req: SandboxWorkerRequest): Promise<SandboxWorkerResponse> {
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
      response => parentPort!.postMessage(response),
      error => {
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
