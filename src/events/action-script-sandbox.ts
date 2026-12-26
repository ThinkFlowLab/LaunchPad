import { Worker } from 'node:worker_threads';
import { Redactor } from '../agent/common.js';
import { publicContent, publicText } from '../core/redaction.js';
import type { Json } from '../core/security.js';
import { computeScriptDigest, computeScriptErrorFingerprint } from './sandbox.js';
import type {
  SandboxHostCallMessage,
  SandboxHostReplyMessage,
  SandboxRunActionRequest,
  SandboxRunActionResponse,
  SandboxValidateActionRequest,
  SandboxValidateActionResponse,
  SandboxWorkerResponse,
} from './sandbox-worker.js';
import {
  AUTOMATION_SCRIPT_LIMITS,
  detectForbiddenScriptApis,
  type AutomationScriptErrorCode,
  type AutomationScriptLogEntry,
  type AutomationScriptOutcome,
  type AutomationScriptPlannedWrite,
  type AutomationScriptRuleContext,
  type AutomationScriptRunResult,
  type AutomationScriptValidation,
} from './action-script-sdk.js';
import type { CanonicalEventEnvelope } from './types.js';

const WATCHDOG_SLACK_MS = 2_000;

export interface AutomationScriptHostResponse {
  ok: boolean;
  status?: number;
  data?: unknown;
  replayed?: boolean;
  dry_run?: boolean;
  run_id?: number | null;
  html_url?: string | null;
  dispatched_at?: string;
  upload_id?: string;
  path?: string;
  bytes?: number;
  error?: string;
  detail?: string;
}

export interface AutomationScriptHostHandlers {
  githubRead: (args: { method: unknown; path: unknown }) => Promise<AutomationScriptHostResponse>;
  githubWrite: (args: Record<string, unknown>) => Promise<AutomationScriptHostResponse>;
  workflowDispatch: (args: Record<string, unknown>) => Promise<AutomationScriptHostResponse>;
  boardWrite: (args: Record<string, unknown>) => Promise<AutomationScriptHostResponse>;
  /** Optional getter returning planned writes recorded during dry-run execution. */
  getPlannedWrites?: () => AutomationScriptPlannedWrite[];
  /** Optional redactor for sanitizing logs, errors, and stacks before returning. */
  redactor?: Redactor;
}

export interface RunAutomationScriptInput {
  script: string;
  envelope: CanonicalEventEnvelope;
  rule: AutomationScriptRuleContext;
  handlers: AutomationScriptHostHandlers;
  dryRun?: boolean;
  limits?: {
    max_cpu_ms?: number;
    max_wall_ms?: number;
    max_github_reads?: number;
    max_writes?: number;
    max_logs?: number;
  };
}

export interface AutomationScriptDryRunItem {
  event_type: string;
  project_id: string;
  repository: string;
  dedup_key: string;
  occurred_at: string;
  outcome: AutomationScriptOutcome | 'error';
  summary?: string;
  reason?: string;
  error_code?: AutomationScriptErrorCode;
  line?: number | null;
  fingerprint?: string | null;
  duration_ms: number;
  reads_count: number;
  writes_count: number;
  planned_writes: AutomationScriptPlannedWrite[];
  logs: AutomationScriptLogEntry[];
}

export interface AutomationScriptDryRunSummary {
  total: number;
  evaluated: number;
  truncated_by_budget: boolean;
  counts: Record<AutomationScriptOutcome | 'error', number>;
  results: AutomationScriptDryRunItem[];
}

function sanitizeActionText(text: string, redactor?: Redactor): string {
  const clean = publicText(text, redactor ?? new Redactor())
    .replace(/\/(?:home|root|app|tmp|var|usr|etc)\/[^\s):'"]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim();
  return (clean || 'Automation script error').slice(0, AUTOMATION_SCRIPT_LIMITS.max_reason_chars);
}

function sanitizeActionStack(stack: string | null | undefined, redactor?: Redactor): string | null {
  if (!stack) return null;
  const clean = publicText(stack, redactor ?? new Redactor())
    .replace(/\/(?:home|root|app|tmp|var|usr|etc)\/[^\s):'"]+/g, '<path>')
    .trim();
  return clean ? clean.slice(0, 2000) : null;
}

function sanitizeLogs(logs: AutomationScriptLogEntry[], redactor?: Redactor): AutomationScriptLogEntry[] {
  const r = redactor ?? new Redactor();
  return logs.slice(0, AUTOMATION_SCRIPT_LIMITS.max_logs).map(entry => ({
    level: entry.level,
    message: publicText(entry.message, r).slice(0, AUTOMATION_SCRIPT_LIMITS.max_log_message_chars),
    ...(entry.meta !== undefined ? { meta: publicContent(entry.meta, r) as Json } : {}),
  }));
}

function createIsolatedWorker(): Worker {
  const worker = new Worker(new URL('./sandbox-worker.js', import.meta.url), {
    env: {},
    workerData: {},
  });
  return worker;
}

/**
 * Validates deterministic automation script byte limit (<= 32 KiB), forbidden API static checks,
 * JS syntax, and presence of top-level `run(event, ctx)` inside an isolated QuickJS WASM worker (`env: {}`).
 */
export async function validateAutomationScript(
  script: string,
  options: { timeoutMs?: number } = {},
): Promise<AutomationScriptValidation> {
  if (typeof script !== 'string' || !script.trim()) {
    return {
      valid: false,
      bytes: 0,
      error_code: 'syntax_error',
      reason: 'Automation script cannot be empty.',
      line: null,
      column: null,
    };
  }
  const bytes = Buffer.byteLength(script, 'utf8');
  if (bytes > AUTOMATION_SCRIPT_LIMITS.max_script_bytes) {
    return {
      valid: false,
      bytes,
      error_code: 'script_too_large',
      reason: `Automation script is ${bytes} bytes, exceeding the ${AUTOMATION_SCRIPT_LIMITS.max_script_bytes}-byte (32 KiB) limit.`,
      line: null,
      column: null,
    };
  }

  const forbidden = detectForbiddenScriptApis(script);
  if (forbidden.length > 0) {
    const first = forbidden[0]!;
    return {
      valid: false,
      bytes,
      error_code: 'forbidden_api',
      reason: `Forbidden API "${first.api}" detected at line ${first.line}; deterministic scripts must use ctx host SDK only.`,
      line: first.line,
      column: null,
      forbidden_apis: forbidden,
    };
  }

  const timeoutMs = Math.max(50, Math.min(500, Math.round(options.timeoutMs ?? 250)));
  const worker = createIsolatedWorker();
  try {
    const res = await new Promise<SandboxValidateActionResponse>((resolve, reject) => {
      const reqId = 1;
      const timer = setTimeout(() => reject(new Error('QuickJS automation script validation timeout')), timeoutMs + WATCHDOG_SLACK_MS);
      timer.unref?.();
      worker.on('message', (msg: SandboxWorkerResponse) => {
        if (msg.kind === 'validate_action' && msg.id === reqId) {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      worker.on('error', err => {
        clearTimeout(timer);
        reject(err);
      });
      worker.on('exit', code => {
        clearTimeout(timer);
        reject(new Error(`QuickJS validation worker exited (${code})`));
      });
      worker.postMessage({
        id: reqId,
        kind: 'validate_action',
        script,
        timeout_ms: timeoutMs,
      } satisfies SandboxValidateActionRequest);
    });
    if (res.valid) {
      return { valid: true, bytes };
    }
    return {
      valid: false,
      bytes,
      error_code: res.error_code ?? 'syntax_error',
      reason: sanitizeActionText(res.reason || 'Automation script validation failed.'),
      line: res.line ?? null,
      column: res.column ?? null,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Validation worker error';
    return {
      valid: false,
      bytes,
      error_code: /timeout/i.test(msg) ? 'timeout' : 'sandbox_error',
      reason: sanitizeActionText(msg),
      line: null,
      column: null,
    };
  } finally {
    await worker.terminate().catch(() => {});
  }
}

async function runOnWorker(
  worker: Worker,
  reqId: number,
  input: RunAutomationScriptInput,
): Promise<AutomationScriptRunResult> {
  const redactor = input.handlers.redactor;
  const scriptDigest = computeScriptDigest(input.script || '');
  const dryRun = input.dryRun ?? input.rule.dry_run;
  const maxCpuMs = Math.max(20, Math.min(AUTOMATION_SCRIPT_LIMITS.max_cpu_ms, Math.round(input.limits?.max_cpu_ms ?? AUTOMATION_SCRIPT_LIMITS.max_cpu_ms)));
  const maxWallMs = Math.max(100, Math.min(AUTOMATION_SCRIPT_LIMITS.max_wall_ms, Math.round(input.limits?.max_wall_ms ?? AUTOMATION_SCRIPT_LIMITS.max_wall_ms)));
  const maxReads = Math.max(0, Math.min(AUTOMATION_SCRIPT_LIMITS.max_github_reads, Math.round(input.limits?.max_github_reads ?? AUTOMATION_SCRIPT_LIMITS.max_github_reads)));
  const maxWrites = Math.max(0, Math.min(AUTOMATION_SCRIPT_LIMITS.max_writes, Math.round(input.limits?.max_writes ?? AUTOMATION_SCRIPT_LIMITS.max_writes)));
  const maxLogs = Math.max(0, Math.min(AUTOMATION_SCRIPT_LIMITS.max_logs, Math.round(input.limits?.max_logs ?? AUTOMATION_SCRIPT_LIMITS.max_logs)));

  const buildPrecheckError = (
    error_code: AutomationScriptErrorCode,
    reason: string,
    line: number | null = null,
  ): AutomationScriptRunResult => {
    const cleanReason = sanitizeActionText(reason, redactor);
    return {
      ok: false,
      outcome: 'error',
      reason: cleanReason,
      error_code,
      line,
      column: null,
      stack: null,
      fingerprint: computeScriptErrorFingerprint({
        script_digest: scriptDigest,
        error_code,
        line,
        reason: cleanReason,
      }),
      duration_ms: 0,
      logs: [],
      reads_count: 0,
      writes_count: 0,
      planned_writes: input.handlers.getPlannedWrites?.() ?? [],
    };
  };

  const scriptBytes = Buffer.byteLength(input.script || '', 'utf8');
  if (scriptBytes === 0 || scriptBytes > AUTOMATION_SCRIPT_LIMITS.max_script_bytes) {
    return buildPrecheckError(
      scriptBytes === 0 ? 'syntax_error' : 'script_too_large',
      scriptBytes === 0
        ? 'Automation script is empty.'
        : `Automation script exceeds ${AUTOMATION_SCRIPT_LIMITS.max_script_bytes}-byte (32 KiB) limit.`,
    );
  }
  const forbidden = detectForbiddenScriptApis(input.script);
  if (forbidden.length > 0) {
    return buildPrecheckError(
      'forbidden_api',
      `Forbidden API "${forbidden[0]!.api}" detected at line ${forbidden[0]!.line}.`,
      forbidden[0]!.line,
    );
  }

  const eventJson = JSON.stringify(input.envelope);
  const eventBytes = Buffer.byteLength(eventJson, 'utf8');
  if (eventBytes > AUTOMATION_SCRIPT_LIMITS.max_event_bytes) {
    return buildPrecheckError(
      'event_too_large',
      `Event payload is ${eventBytes} bytes, exceeding ${AUTOMATION_SCRIPT_LIMITS.max_event_bytes}-byte (128 KiB) limit.`,
    );
  }

  const ruleJson = JSON.stringify({ ...input.rule, dry_run: dryRun });

  // Defense-in-depth main-thread quotas alongside worker quotas.
  let mainReads = 0;
  let mainWrites = 0;
  let settled = false;

  const dispatchHostCall = async (msg: SandboxHostCallMessage) => {
    let response: AutomationScriptHostResponse;
    try {
      const payload = JSON.parse(msg.payload_json || '{}') as Record<string, unknown>;
      if (msg.op === 'github.read') {
        if (mainReads >= maxReads) {
          response = { ok: false, status: 429, error: 'read_limit_exceeded', detail: `Exceeded maximum ${maxReads} reads.` };
        } else {
          mainReads++;
          response = await input.handlers.githubRead({ method: payload.method, path: payload.path });
        }
      } else if (msg.op === 'github.write') {
        if (mainWrites >= maxWrites) {
          response = { ok: false, status: 429, error: 'write_limit_exceeded', detail: `Exceeded maximum ${maxWrites} writes.` };
        } else {
          mainWrites++;
          response = await input.handlers.githubWrite(payload);
        }
      } else if (msg.op === 'workflow.dispatch') {
        if (mainWrites >= maxWrites) {
          response = { ok: false, status: 429, error: 'write_limit_exceeded', detail: `Exceeded maximum ${maxWrites} writes.` };
        } else {
          mainWrites++;
          response = await input.handlers.workflowDispatch(payload);
        }
      } else if (msg.op === 'board.write') {
        if (mainWrites >= maxWrites) {
          response = { ok: false, status: 429, error: 'write_limit_exceeded', detail: `Exceeded maximum ${maxWrites} writes.` };
        } else {
          mainWrites++;
          response = await input.handlers.boardWrite(payload);
        }
      } else {
        response = { ok: false, status: 400, error: 'unsupported_host_op', detail: `Unsupported host op: ${String(msg.op)}` };
      }
    } catch (error) {
      response = {
        ok: false,
        status: 500,
        error: 'host_call_failed',
        detail: sanitizeActionText(error instanceof Error ? error.message : String(error), redactor),
      };
    }

    if (settled) return;
    const sanitized = publicContent(response as unknown as Json, redactor ?? new Redactor());
    let resultJson = JSON.stringify(sanitized);
    if (msg.op === 'github.read' && Buffer.byteLength(resultJson, 'utf8') > AUTOMATION_SCRIPT_LIMITS.max_read_response_bytes) {
      resultJson = JSON.stringify({
        ok: false,
        status: 413,
        error: 'github_response_too_large',
        detail: `GitHub read response exceeded ${AUTOMATION_SCRIPT_LIMITS.max_read_response_bytes} bytes.`,
      });
    }
    try {
      worker.postMessage({
        id: reqId,
        kind: 'host_reply',
        call_id: msg.call_id,
        result_json: resultJson,
      } satisfies SandboxHostReplyMessage);
    } catch {
      /* worker may already have exited on timeout */
    }
  };

  try {
    const raw = await new Promise<SandboxRunActionResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('QuickJS automation script wall watchdog timeout'));
      }, maxWallMs + WATCHDOG_SLACK_MS);
      timer.unref?.();

      const onMessage = (msg: SandboxWorkerResponse) => {
        if (msg.id !== reqId) return;
        if (msg.kind === 'host_call') {
          void dispatchHostCall(msg);
          return;
        }
        if (msg.kind === 'run_action') {
          cleanup();
          resolve(msg);
        }
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onExit = (code: number) => {
        cleanup();
        reject(new Error(`QuickJS action worker exited (${code})`));
      };
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
      };

      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.on('exit', onExit);

      worker.postMessage({
        id: reqId,
        kind: 'run_action',
        script: input.script,
        event_json: eventJson,
        rule_json: ruleJson,
        dry_run: dryRun,
        max_cpu_ms: maxCpuMs,
        max_wall_ms: maxWallMs,
        max_github_reads: maxReads,
        max_writes: maxWrites,
        max_logs: maxLogs,
      } satisfies SandboxRunActionRequest);
    });

    const cleanLogs = sanitizeLogs(raw.logs, redactor);
    const plannedWrites = input.handlers.getPlannedWrites?.() ?? [];
    if (!raw.ok || raw.outcome === 'error') {
      const cleanReason = sanitizeActionText(raw.reason || 'Automation script error', redactor);
      const errorCode = raw.error_code ?? 'runtime_error';
      const line = raw.line ?? null;
      return {
        ok: false,
        outcome: 'error',
        reason: cleanReason,
        error_code: errorCode,
        line,
        column: raw.column ?? null,
        stack: sanitizeActionStack(raw.stack, redactor),
        fingerprint: computeScriptErrorFingerprint({
          script_digest: scriptDigest,
          error_code: errorCode,
          line,
          reason: cleanReason,
        }),
        duration_ms: raw.duration_ms,
        logs: cleanLogs,
        reads_count: raw.reads_count,
        writes_count: raw.writes_count,
        planned_writes: plannedWrites,
      };
    }

    let data: Json | undefined;
    if (raw.data_json) {
      try { data = publicContent(JSON.parse(raw.data_json), redactor ?? new Redactor()) as Json; } catch { /* ignore */ }
    }
    let hints: Json | undefined;
    if (raw.hints_json) {
      try { hints = publicContent(JSON.parse(raw.hints_json), redactor ?? new Redactor()) as Json; } catch { /* ignore */ }
    }

    return {
      ok: true,
      outcome: raw.outcome,
      ...(raw.summary !== undefined ? { summary: sanitizeActionText(raw.summary, redactor) } : {}),
      ...(raw.reason !== undefined ? { reason: sanitizeActionText(raw.reason, redactor) } : {}),
      ...(data !== undefined ? { data } : {}),
      ...(hints !== undefined ? { hints } : {}),
      duration_ms: raw.duration_ms,
      logs: cleanLogs,
      reads_count: raw.reads_count,
      writes_count: raw.writes_count,
      planned_writes: plannedWrites,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Automation script worker failure';
    const isWall = /watchdog|timeout/i.test(msg);
    const errorCode: AutomationScriptErrorCode = isWall ? 'wall_timeout' : 'sandbox_error';
    const cleanReason = sanitizeActionText(msg, redactor);
    return {
      ok: false,
      outcome: 'error',
      reason: cleanReason,
      error_code: errorCode,
      line: null,
      column: null,
      stack: null,
      fingerprint: computeScriptErrorFingerprint({
        script_digest: scriptDigest,
        error_code: errorCode,
        line: null,
        reason: cleanReason,
      }),
      duration_ms: isWall ? maxWallMs : 0,
      logs: [],
      reads_count: mainReads,
      writes_count: mainWrites,
      planned_writes: input.handlers.getPlannedWrites?.() ?? [],
    };
  }
}

/**
 * Runs a deterministic automation script (`async function run(event, ctx)`) in a dedicated isolated
 * unprivileged QuickJS WASM worker (`env: {}`), always terminating the worker on completion or watchdog timeout.
 */
export async function runAutomationScript(input: RunAutomationScriptInput): Promise<AutomationScriptRunResult> {
  const worker = createIsolatedWorker();
  try {
    return await runOnWorker(worker, 1, input);
  } finally {
    await worker.terminate().catch(() => {});
  }
}

/**
 * Batch dry-run for a deterministic automation script against historical event envelopes.
 * Each event runs in its own fresh QuickJSRuntime + QuickJSContext; if a single event triggers a
 * worker crash/watchdog, the worker is replaced cleanly for remaining events.
 */
export async function dryRunAutomationScript(input: {
  script: string;
  envelopes: readonly CanonicalEventEnvelope[];
  rule: AutomationScriptRuleContext;
  createHandlers: (envelope: CanonicalEventEnvelope) => AutomationScriptHostHandlers;
  totalBudgetMs?: number;
  perEventLimits?: RunAutomationScriptInput['limits'];
}): Promise<AutomationScriptDryRunSummary> {
  const counts: Record<AutomationScriptOutcome | 'error', number> = {
    done: 0,
    skip: 0,
    escalate: 0,
    error: 0,
  };
  const capped = input.envelopes.slice(0, AUTOMATION_SCRIPT_LIMITS.max_dry_run_events);
  if (!capped.length) {
    return { total: 0, evaluated: 0, truncated_by_budget: false, counts, results: [] };
  }

  const totalBudgetMs = Math.max(
    1_000,
    Math.min(AUTOMATION_SCRIPT_LIMITS.dry_run_total_budget_ms, input.totalBudgetMs ?? AUTOMATION_SCRIPT_LIMITS.dry_run_total_budget_ms),
  );
  const deadline = Date.now() + totalBudgetMs;
  const results: AutomationScriptDryRunItem[] = [];
  let truncatedByBudget = false;
  let worker: Worker | null = createIsolatedWorker();
  let nextReqId = 1;

  try {
    for (const envelope of capped) {
      const remaining = deadline - Date.now();
      if (remaining <= 50) {
        truncatedByBudget = true;
        break;
      }
      if (!worker) worker = createIsolatedWorker();
      const handlers = input.createHandlers(envelope);
      const perWall = Math.min(
        input.perEventLimits?.max_wall_ms ?? 5_000,
        Math.max(200, remaining),
      );
      const res = await runOnWorker(worker, nextReqId++, {
        script: input.script,
        envelope,
        rule: { ...input.rule, dry_run: true },
        handlers,
        dryRun: true,
        limits: {
          ...input.perEventLimits,
          max_wall_ms: perWall,
        },
      });
      if (res.error_code === 'wall_timeout' || res.error_code === 'sandbox_error') {
        await worker.terminate().catch(() => {});
        worker = null;
      }
      counts[res.outcome]++;
      results.push({
        event_type: envelope.event_type,
        project_id: envelope.project.id,
        repository: envelope.project.repository,
        dedup_key: envelope.dedup_key,
        occurred_at: envelope.occurred_at,
        outcome: res.outcome,
        ...(res.summary !== undefined ? { summary: res.summary } : {}),
        ...(res.reason !== undefined ? { reason: res.reason } : {}),
        ...(res.error_code ? { error_code: res.error_code } : {}),
        ...(res.line !== undefined ? { line: res.line } : {}),
        ...(res.fingerprint ? { fingerprint: res.fingerprint } : {}),
        duration_ms: res.duration_ms,
        reads_count: res.reads_count,
        writes_count: res.writes_count,
        planned_writes: res.planned_writes,
        logs: res.logs,
      });
    }
  } finally {
    if (worker) await worker.terminate().catch(() => {});
  }

  return {
    total: capped.length,
    evaluated: results.length,
    truncated_by_budget: truncatedByBudget || results.length < capped.length,
    counts,
    results,
  };
}
