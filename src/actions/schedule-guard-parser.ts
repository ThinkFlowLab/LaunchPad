import { parse } from 'yaml';

export type CancelInProgressMode = 'false' | 'true' | 'expression' | 'unset';

/**
 * Top-level `concurrency.queue`. GitHub's default (`single`, also when unset) keeps at most one pending run per group and a
 * newer pending run replaces it; `max` keeps up to 100 pending runs and drops none, so a periodic workflow whose run can
 * take longer than its period builds a backlog of runs testing ever older commits.
 */
export type ConcurrencyQueueMode = 'single' | 'max' | 'expression' | 'unset';

export type EventBranchMismatchKind = 'schedule_only' | 'dispatch_only' | 'event_divergent';

export interface EventBranchMismatchJob {
  job_id: string;
  job_name: string;
  kind: EventBranchMismatchKind;
}

export interface ParsedActionsCron {
  raw: string;
  minutes: number[];
  hours: number[];
  minuteSet: Set<number>;
  hourSet: Set<number>;
  domSet: Set<number>;
  monthSet: Set<number>;
  dowSet: Set<number>;
  domWild: boolean;
  dowWild: boolean;
}

export interface ParsedScheduledWorkflow {
  workflow_path: string;
  workflow_basename: string;
  workflow_name: string;
  crons: string[];
  invalid_crons: string[];
  has_workflow_dispatch: boolean;
  required_inputs_missing_default: string[];
  event_branch_mismatch_jobs: EventBranchMismatchJob[];
  has_concurrency: boolean;
  concurrency_group: string | null;
  cancel_in_progress: CancelInProgressMode;
  concurrency_queue: ConcurrencyQueueMode;
  has_schedule_guard: boolean;
  parse_error: string | null;
}

export interface WorkflowRecommendation {
  code:
    | 'missing_workflow_dispatch'
    | 'required_inputs_missing_default'
    | 'event_branch_mismatch'
    | 'invalid_cron'
    | 'invalid_yaml'
    | 'concurrency_cancel_in_progress_true'
    | 'concurrency_queue_max'
    | 'concurrency_missing'
    | 'schedule_guard_recommended';
  severity: 'warn' | 'info';
  message: string;
}

export interface WorkflowCycleWindow {
  cycleAtMs: number;
  nextCycleAtMs: number;
  cycleKey: string;
}

export interface DueWorkflowCycle extends WorkflowCycleWindow {
  subGrace: boolean;
}

const MONTH_NAMES: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

const MAX_SCAN_DAYS = 366 * 5;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** Whether a repository-relative path is a top-level workflow file under `.github/workflows/`. */
export function isWorkflowFilePath(path: string): boolean {
  if (!path || path.length > 220 || /[\x00-\x1f\x7f\\]/.test(path) || path.includes('..')) return false;
  return /^\.github\/workflows\/[^/]+\.(?:ya?ml)$/i.test(path);
}

/** Normalizes a workflow filename or `.github/workflows/<name>.yml` path; returns null if invalid. */
export function normalizeGuardWorkflowPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim().replace(/^\/+/, '');
  if (!value) return null;
  if (!value.includes('/')) value = `.github/workflows/${value}`;
  if (!isWorkflowFilePath(value)) return null;
  return value;
}

export function workflowBasename(workflowPath: string): string {
  const clean = workflowPath.trim();
  const slash = clean.lastIndexOf('/');
  return slash >= 0 ? clean.slice(slash + 1) : clean;
}

function parseTokenValue(raw: string, names?: Record<string, number>): number | null {
  const upper = raw.toUpperCase();
  if (names && Object.prototype.hasOwnProperty.call(names, upper)) return names[upper]!;
  if (!/^\d+$/.test(raw)) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) ? num : null;
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  options: { names?: Record<string, number>; mapSevenToZero?: boolean } = {},
): Set<number> | null {
  const values = new Set<number>();
  if (!raw) return null;
  for (const part of raw.split(',')) {
    if (!part) return null;
    const slashParts = part.split('/');
    if (slashParts.length > 2) return null;
    const rangeExpr = slashParts[0]!;
    const stepRaw = slashParts[1];
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) return null;
      step = Number(stepRaw);
      if (!Number.isSafeInteger(step) || step < 1 || step > max + 1) return null;
    }

    let start: number;
    let end: number;
    if (rangeExpr === '*') {
      start = min;
      end = options.mapSevenToZero ? 6 : max;
    } else if (rangeExpr.includes('-')) {
      const bounds = rangeExpr.split('-');
      if (bounds.length !== 2) return null;
      const a = parseTokenValue(bounds[0]!, options.names);
      let b = parseTokenValue(bounds[1]!, options.names);
      if (a === null || b === null) return null;
      // Allow named weekday ranges ending at SUN (e.g. FRI-SUN => 5-7 -> 5, 6, 0).
      if (options.mapSevenToZero && b === 0 && a > 0 && /^[A-Z]+$/i.test(bounds[1]!)) b = 7;
      start = a;
      end = b;
    } else {
      const single = parseTokenValue(rangeExpr, options.names);
      if (single === null) return null;
      start = single;
      end = stepRaw !== undefined ? (options.mapSevenToZero ? 6 : max) : single;
    }

    if (start < min || end > max || start > end) return null;
    for (let v = start; v <= end; v += step) {
      values.add(options.mapSevenToZero && v === 7 ? 0 : v);
    }
  }
  return values.size > 0 ? values : null;
}

/**
 * Parses a GitHub Actions 5-field UTC POSIX cron expression (`min hour dom month dow`).
 * Supports numeric fields, `*`, steps, ranges, lists, `7` as Sunday, and `JAN-DEC` / `SUN-SAT` names.
 * Returns null for invalid expressions instead of throwing.
 */
export function parseActionsCron(raw: string): ParsedActionsCron | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return null;
  const minuteSet = parseCronField(parts[0]!, 0, 59);
  const hourSet = parseCronField(parts[1]!, 0, 23);
  const domSet = parseCronField(parts[2]!, 1, 31);
  const monthSet = parseCronField(parts[3]!, 1, 12, { names: MONTH_NAMES });
  const dowSet = parseCronField(parts[4]!, 0, 7, { names: DOW_NAMES, mapSevenToZero: true });
  if (!minuteSet || !hourSet || !domSet || !monthSet || !dowSet) return null;
  return {
    raw: trimmed,
    minutes: [...minuteSet].sort((a, b) => a - b),
    hours: [...hourSet].sort((a, b) => a - b),
    minuteSet,
    hourSet,
    domSet,
    monthSet,
    dowSet,
    domWild: parts[2] === '*',
    dowWild: parts[4] === '*',
  };
}

function dayMatches(cron: ParsedActionsCron, date: Date): boolean {
  const month = date.getUTCMonth() + 1;
  if (!cron.monthSet.has(month)) return false;
  const dom = cron.domSet.has(date.getUTCDate());
  const dow = cron.dowSet.has(date.getUTCDay());
  return cron.domWild ? dow : cron.dowWild ? dom : dom || dow;
}

/** Earliest UTC cron fire timestamp strictly greater than `afterMs`. */
export function nextActionsCronTick(cron: ParsedActionsCron, afterMs: number): number | null {
  if (!Number.isFinite(afterMs)) return null;
  const earliestMs = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const startDate = new Date(earliestMs);
  const firstDayMs = Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate());
  for (let offset = 0; offset < MAX_SCAN_DAYS; offset++) {
    const dayMs = firstDayMs + offset * DAY_MS;
    const date = new Date(dayMs);
    if (!dayMatches(cron, date)) continue;
    for (const hour of cron.hours) {
      for (const minute of cron.minutes) {
        const at = dayMs + (hour * 60 + minute) * MINUTE_MS;
        if (at >= earliestMs) return at;
      }
    }
  }
  return null;
}

/** Most recent UTC cron fire timestamp less than or equal to `atOrBeforeMs`. */
export function previousActionsCronTick(cron: ParsedActionsCron, atOrBeforeMs: number): number | null {
  if (!Number.isFinite(atOrBeforeMs)) return null;
  const latestMs = Math.floor(atOrBeforeMs / MINUTE_MS) * MINUTE_MS;
  const startDate = new Date(latestMs);
  const firstDayMs = Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate());
  for (let offset = 0; offset < MAX_SCAN_DAYS; offset++) {
    const dayMs = firstDayMs - offset * DAY_MS;
    const date = new Date(dayMs);
    if (!dayMatches(cron, date)) continue;
    for (let hi = cron.hours.length - 1; hi >= 0; hi--) {
      const hour = cron.hours[hi]!;
      for (let mi = cron.minutes.length - 1; mi >= 0; mi--) {
        const minute = cron.minutes[mi]!;
        const at = dayMs + (hour * 60 + minute) * MINUTE_MS;
        if (at <= latestMs) return at;
      }
    }
  }
  return null;
}

/** Computes the next upcoming UTC cron tick across all valid crons of a workflow. */
export function nextWorkflowCycleAt(crons: readonly string[], afterMs: number): number | null {
  let best: number | null = null;
  for (const expr of crons) {
    const parsed = parseActionsCron(expr);
    if (!parsed) continue;
    const next = nextActionsCronTick(parsed, afterMs);
    if (next !== null && (best === null || next < best)) best = next;
  }
  return best;
}

/**
 * Resolves the active logical cron cycle `[cycleAtMs, nextCycleAtMs)` containing `atMs`
 * across all `on.schedule` cron entries of a workflow.
 */
export function resolveWorkflowCycle(crons: readonly string[], atMs: number): WorkflowCycleWindow | null {
  const parsed = crons.map(parseActionsCron).filter((c): c is ParsedActionsCron => c !== null);
  if (!parsed.length) return null;
  let cycleAtMs: number | null = null;
  for (const cron of parsed) {
    const prev = previousActionsCronTick(cron, atMs);
    if (prev !== null && (cycleAtMs === null || prev > cycleAtMs)) cycleAtMs = prev;
  }
  if (cycleAtMs === null) return null;
  let nextCycleAtMs: number | null = null;
  for (const cron of parsed) {
    const next = nextActionsCronTick(cron, cycleAtMs);
    if (next !== null && (nextCycleAtMs === null || next < nextCycleAtMs)) nextCycleAtMs = next;
  }
  if (nextCycleAtMs === null) return null;
  return {
    cycleAtMs,
    nextCycleAtMs,
    cycleKey: new Date(cycleAtMs).toISOString(),
  };
}

/**
 * Resolves the due missed-schedule cycle (if any) at `nowMs` given `graceMs`, `baselineMs`,
 * and an optional `maxStaleLagMs` backfill guard.
 *
 * - Normal crons (`period >= graceMs`): only evaluates the active cycle `[latestCycle, nextCycle)`
 *   once `nowMs >= latestCycle + graceMs`.
 * - High-frequency crons (`period < graceMs`, e.g. every 5m with 15m grace): evaluates the most
 *   recent cycle whose grace deadline has passed (`cutoff = nowMs - graceMs`) so a continuous
 *   GitHub outage longer than `graceMs` still triggers a single catch-up dispatch.
 */
export function resolveDueWorkflowCycle(
  crons: readonly string[],
  nowMs: number,
  graceMs: number,
  baselineMs: number,
  maxStaleLagMs?: number,
): DueWorkflowCycle | null {
  const latest = resolveWorkflowCycle(crons, nowMs);
  if (!latest) return null;
  const periodMs = latest.nextCycleAtMs - latest.cycleAtMs;
  if (periodMs >= graceMs) {
    if (nowMs < latest.cycleAtMs + graceMs) return null;
    if (latest.cycleAtMs < baselineMs) return null;
    if (maxStaleLagMs !== undefined && nowMs - latest.cycleAtMs > maxStaleLagMs) return null;
    return { ...latest, subGrace: false };
  }
  const due = resolveWorkflowCycle(crons, nowMs - graceMs);
  if (!due) return null;
  if (due.cycleAtMs < baselineMs) return null;
  if (maxStaleLagMs !== undefined && nowMs - due.cycleAtMs > maxStaleLagMs) return null;
  return { ...due, subGrace: true };
}

function hasValidInputDefault(inputDef: unknown): boolean {
  if (!inputDef || typeof inputDef !== 'object' || Array.isArray(inputDef)) return false;
  const obj = inputDef as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(obj, 'default')) return false;
  const val = obj.default;
  if (val === undefined || val === null) return false;
  if (typeof val === 'boolean' || typeof val === 'number') return true;
  return String(val).trim() !== '';
}

function isInputRequired(inputDef: unknown): boolean {
  if (!inputDef || typeof inputDef !== 'object' || Array.isArray(inputDef)) return false;
  const req = (inputDef as Record<string, unknown>).required;
  return req === true || (typeof req === 'string' && req.trim().toLowerCase() === 'true');
}

function parseConcurrency(doc: Record<string, unknown>): {
  has_concurrency: boolean;
  concurrency_group: string | null;
  cancel_in_progress: CancelInProgressMode;
  concurrency_queue: ConcurrencyQueueMode;
} {
  const none = { has_concurrency: false, concurrency_group: null, cancel_in_progress: 'unset', concurrency_queue: 'unset' } as const;
  if (!Object.prototype.hasOwnProperty.call(doc, 'concurrency') || doc.concurrency == null) return none;
  if (typeof doc.concurrency === 'string') {
    const group = doc.concurrency.trim();
    return {
      has_concurrency: group.length > 0,
      concurrency_group: group || null,
      cancel_in_progress: group.length > 0 ? 'false' : 'unset',
      concurrency_queue: 'unset',
    };
  }
  if (typeof doc.concurrency === 'object' && !Array.isArray(doc.concurrency)) {
    const obj = doc.concurrency as Record<string, unknown>;
    const group = typeof obj.group === 'string' ? obj.group.trim() : '';
    const hasCip = Object.prototype.hasOwnProperty.call(obj, 'cancel-in-progress');
    const rawCip = obj['cancel-in-progress'];
    let mode: CancelInProgressMode = 'unset';
    if (hasCip) {
      if (rawCip === false || (typeof rawCip === 'string' && rawCip.trim().toLowerCase() === 'false')) {
        mode = 'false';
      } else if (rawCip === true || (typeof rawCip === 'string' && rawCip.trim().toLowerCase() === 'true')) {
        mode = 'true';
      } else if (typeof rawCip === 'string' && rawCip.includes('${{')) {
        mode = 'expression';
      } else if (rawCip !== undefined && rawCip !== null) {
        mode = 'expression';
      }
    } else if (group) {
      // GitHub Actions defaults cancel-in-progress to false when concurrency.group is configured without it.
      mode = 'false';
    }
    // Like cancel-in-progress, a value that is not a plain `single` or `max` (an expression) is kept as `expression`:
    // it may evaluate to `max`.
    const rawQueue = obj.queue;
    const queueText = typeof rawQueue === 'string' ? rawQueue.trim().toLowerCase() : '';
    const queue: ConcurrencyQueueMode = rawQueue === undefined || rawQueue === null
      ? 'unset'
      : queueText === 'max' ? 'max' : queueText === 'single' ? 'single' : 'expression';
    return {
      has_concurrency: group.length > 0,
      concurrency_group: group || null,
      cancel_in_progress: mode,
      concurrency_queue: queue,
    };
  }
  return none;
}

function detectScheduleGuard(root: Record<string, unknown>): boolean {
  const jobsNode = root.jobs;
  if (!jobsNode || typeof jobsNode !== 'object' || Array.isArray(jobsNode)) return false;
  const scheduleEventPattern = /(?:github\.event_name|GITHUB_EVENT_NAME)\b[^\n]{0,120}\bschedule\b|\bschedule\b[^\n]{0,120}(?:github\.event_name|GITHUB_EVENT_NAME)\b/i;
  for (const [jobId, rawJob] of Object.entries(jobsNode as Record<string, unknown>)) {
    if (!rawJob || typeof rawJob !== 'object' || Array.isArray(rawJob)) continue;
    const job = rawJob as Record<string, unknown>;
    if (/guard/i.test(jobId) && typeof job.if === 'string' && scheduleEventPattern.test(job.if)) {
      return true;
    }
    const steps = Array.isArray(job.steps) ? job.steps : [];
    for (const step of steps) {
      if (!step || typeof step !== 'object' || Array.isArray(step)) continue;
      const stepObj = step as Record<string, unknown>;
      if (typeof stepObj.run === 'string' && scheduleEventPattern.test(stepObj.run)) return true;
      if (typeof stepObj.if === 'string' && scheduleEventPattern.test(stepObj.if)) return true;
    }
  }
  return false;
}

type GhPrimitive = null | boolean | number | string;
type GhValue = GhPrimitive | GhValue[] | { [key: string]: GhValue };

type ExprToken =
  | { kind: 'str'; value: string }
  | { kind: 'num'; value: number }
  | { kind: 'bool'; value: boolean }
  | { kind: 'null' }
  | { kind: 'ident'; value: string }
  | { kind: 'op'; value: '||' | '&&' | '==' | '!=' | '<=' | '>=' | '<' | '>' | '!' }
  | { kind: 'punct'; value: '(' | ')' | '[' | ']' | '.' | ',' | '*' };

type ExprNode =
  | { kind: 'lit'; value: GhPrimitive }
  | { kind: 'ident'; name: string }
  | { kind: 'member'; object: ExprNode; prop: string }
  | { kind: 'index'; object: ExprNode; index: ExprNode }
  | { kind: 'call'; name: string; args: ExprNode[] }
  | { kind: 'unary'; op: '!'; arg: ExprNode }
  | { kind: 'binary'; op: '||' | '&&' | '==' | '!=' | '<=' | '>=' | '<' | '>'; left: ExprNode; right: ExprNode };

type EvalValue =
  | { kind: 'const'; value: GhValue }
  | { kind: 'sym'; repr: string };

interface WorkflowDispatchInputDefaults {
  typed: Map<string, GhPrimitive>;
  rawStrings: Map<string, string | null>;
}

interface ExprEvalEnv {
  eventName: 'schedule' | 'workflow_dispatch';
  scheduleCron: string | null;
  scheduleHasCron: boolean;
  inputsTyped: Map<string, GhPrimitive> | null;
  inputsRaw: Map<string, string | null> | null;
}

const MAX_EXPR_LENGTH = 4096;
const MAX_EXPR_TOKENS = 512;
const MAX_EXPR_DEPTH = 32;

function extractWorkflowDispatchInputDefaults(onObj: Record<string, unknown>): WorkflowDispatchInputDefaults {
  const typed = new Map<string, GhPrimitive>();
  const rawStrings = new Map<string, string | null>();
  const wdNode = onObj.workflow_dispatch;
  if (!wdNode || typeof wdNode !== 'object' || Array.isArray(wdNode)) return { typed, rawStrings };
  const inputsNode = (wdNode as Record<string, unknown>).inputs;
  if (!inputsNode || typeof inputsNode !== 'object' || Array.isArray(inputsNode)) return { typed, rawStrings };

  for (const [inputName, rawDef] of Object.entries(inputsNode as Record<string, unknown>)) {
    const key = inputName.toLowerCase();
    const def = rawDef && typeof rawDef === 'object' && !Array.isArray(rawDef)
      ? (rawDef as Record<string, unknown>)
      : {};
    const type = typeof def.type === 'string' ? def.type.trim().toLowerCase() : 'string';
    const hasDefault = Object.prototype.hasOwnProperty.call(def, 'default')
      && def.default !== undefined
      && def.default !== null;
    const rawDefault = hasDefault ? def.default : undefined;

    if (type === 'boolean') {
      const boolVal = rawDefault === true || (typeof rawDefault === 'string' && rawDefault.trim().toLowerCase() === 'true');
      typed.set(key, boolVal);
      rawStrings.set(key, hasDefault ? String(boolVal) : null);
    } else if (type === 'number') {
      const numVal = typeof rawDefault === 'number'
        ? rawDefault
        : typeof rawDefault === 'string' && rawDefault.trim() !== ''
          ? Number(rawDefault)
          : NaN;
      typed.set(key, Number.isFinite(numVal) ? numVal : '');
      rawStrings.set(key, hasDefault ? String(rawDefault) : null);
    } else {
      const strVal = hasDefault ? String(rawDefault) : '';
      typed.set(key, strVal);
      rawStrings.set(key, hasDefault ? strVal : null);
    }
  }
  return { typed, rawStrings };
}

function unwrapGhExpression(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_EXPR_LENGTH) return null;
  if (trimmed.startsWith('${{') && trimmed.endsWith('}}')) {
    const inner = trimmed.slice(3, -2);
    // Reject mixed template strings such as "${{ a }} foo ${{ b }}".
    if (inner.includes('}}') || inner.includes('${{')) return null;
    return inner.trim();
  }
  if (trimmed.includes('${{') || trimmed.includes('}}')) return null;
  return trimmed;
}

function tokenizeGhExpression(src: string): ExprToken[] | null {
  const tokens: ExprToken[] = [];
  let i = 0;
  const len = src.length;
  while (i < len) {
    if (tokens.length >= MAX_EXPR_TOKENS) return null;
    const ch = src[i]!;
    if (/\s/.test(ch)) { i++; continue; }

    if (ch === "'") {
      i++;
      let value = '';
      let closed = false;
      while (i < len) {
        if (src[i] === "'") {
          if (i + 1 < len && src[i + 1] === "'") {
            value += "'";
            i += 2;
          } else {
            i++;
            closed = true;
            break;
          }
        } else {
          value += src[i]!;
          i++;
        }
      }
      if (!closed) return null;
      tokens.push({ kind: 'str', value });
      continue;
    }

    const two = src.slice(i, i + 2);
    if (two === '||' || two === '&&' || two === '==' || two === '!=' || two === '<=' || two === '>=') {
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }

    if (ch === '<' || ch === '>' || ch === '!') {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }

    if (ch === '(' || ch === ')' || ch === '[' || ch === ']' || ch === '.' || ch === ',' || ch === '*') {
      tokens.push({ kind: 'punct', value: ch });
      i++;
      continue;
    }

    if (
      (ch >= '0' && ch <= '9')
      || (ch === '-' && i + 1 < len && src[i + 1]! >= '0' && src[i + 1]! <= '9')
    ) {
      const rest = src.slice(i);
      const match = rest.match(/^-?(?:0x[0-9a-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i);
      if (!match) return null;
      const num = Number(match[0]);
      if (!Number.isFinite(num)) return null;
      tokens.push({ kind: 'num', value: num });
      i += match[0].length;
      continue;
    }

    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      let end = i + 1;
      while (end < len) {
        const c = src[end]!;
        if (
          (c >= 'a' && c <= 'z')
          || (c >= 'A' && c <= 'Z')
          || (c >= '0' && c <= '9')
          || c === '_'
          || c === '-'
        ) {
          end++;
        } else {
          break;
        }
      }
      const word = src.slice(i, end);
      const lower = word.toLowerCase();
      if (lower === 'true') tokens.push({ kind: 'bool', value: true });
      else if (lower === 'false') tokens.push({ kind: 'bool', value: false });
      else if (lower === 'null') tokens.push({ kind: 'null' });
      else tokens.push({ kind: 'ident', value: word });
      i = end;
      continue;
    }

    return null;
  }
  return tokens;
}

function parseGhExpression(raw: string): ExprNode | null {
  const unwrapped = unwrapGhExpression(raw);
  if (!unwrapped) return null;
  const tokens = tokenizeGhExpression(unwrapped);
  if (!tokens || !tokens.length) return null;

  let pos = 0;
  let depth = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  const withDepth = <T>(fn: () => T | null): T | null => {
    depth++;
    if (depth > MAX_EXPR_DEPTH) return null;
    const res = fn();
    depth--;
    return res;
  };

  const parseOr = (): ExprNode | null => {
    let left = parseAnd();
    if (!left) return null;
    while (peek()?.kind === 'op' && (peek() as { kind: 'op'; value: string }).value === '||') {
      consume();
      const right = parseAnd();
      if (!right) return null;
      left = { kind: 'binary', op: '||', left, right };
    }
    return left;
  };

  const parseAnd = (): ExprNode | null => {
    let left = parseEquality();
    if (!left) return null;
    while (peek()?.kind === 'op' && (peek() as { kind: 'op'; value: string }).value === '&&') {
      consume();
      const right = parseEquality();
      if (!right) return null;
      left = { kind: 'binary', op: '&&', left, right };
    }
    return left;
  };

  const parseEquality = (): ExprNode | null => {
    let left = parseComparison();
    if (!left) return null;
    while (peek()?.kind === 'op') {
      const op = (peek() as { kind: 'op'; value: string }).value;
      if (op !== '==' && op !== '!=') break;
      consume();
      const right = parseComparison();
      if (!right) return null;
      left = { kind: 'binary', op, left, right };
    }
    return left;
  };

  const parseComparison = (): ExprNode | null => {
    let left = parseUnary();
    if (!left) return null;
    while (peek()?.kind === 'op') {
      const op = (peek() as { kind: 'op'; value: string }).value;
      if (op !== '<' && op !== '<=' && op !== '>' && op !== '>=') break;
      consume();
      const right = parseUnary();
      if (!right) return null;
      left = { kind: 'binary', op, left, right };
    }
    return left;
  };

  const parseUnary = (): ExprNode | null => {
    const tok = peek();
    if (tok?.kind === 'op' && tok.value === '!') {
      consume();
      return withDepth(() => {
        const arg = parseUnary();
        return arg ? { kind: 'unary', op: '!', arg } : null;
      });
    }
    return parsePostfix();
  };

  const parsePostfix = (): ExprNode | null => {
    let node = parsePrimary();
    if (!node) return null;
    while (pos < tokens.length) {
      const tok = peek();
      if (tok?.kind === 'punct' && tok.value === '.') {
        consume();
        const propTok = consume();
        if (!propTok) return null;
        if (propTok.kind === 'ident') {
          node = { kind: 'member', object: node, prop: propTok.value };
        } else if (propTok.kind === 'bool') {
          node = { kind: 'member', object: node, prop: String(propTok.value) };
        } else if (propTok.kind === 'null') {
          node = { kind: 'member', object: node, prop: 'null' };
        } else if (propTok.kind === 'punct' && propTok.value === '*') {
          node = { kind: 'member', object: node, prop: '*' };
        } else {
          return null;
        }
      } else if (tok?.kind === 'punct' && tok.value === '[') {
        consume();
        const idx = withDepth(parseOr);
        if (!idx) return null;
        const close = consume();
        if (!close || close.kind !== 'punct' || close.value !== ']') return null;
        node = { kind: 'index', object: node, index: idx };
      } else {
        break;
      }
    }
    return node;
  };

  const parsePrimary = (): ExprNode | null => {
    const tok = consume();
    if (!tok) return null;
    if (tok.kind === 'str' || tok.kind === 'num' || tok.kind === 'bool') {
      return { kind: 'lit', value: tok.value };
    }
    if (tok.kind === 'null') return { kind: 'lit', value: null };
    if (tok.kind === 'ident') {
      const next = peek();
      if (next?.kind === 'punct' && next.value === '(') {
        consume();
        return withDepth(() => {
          const args: ExprNode[] = [];
          if (!(peek()?.kind === 'punct' && (peek() as { kind: 'punct'; value: string }).value === ')')) {
            while (true) {
              const arg = parseOr();
              if (!arg) return null;
              args.push(arg);
              const sep = peek();
              if (sep?.kind === 'punct' && sep.value === ',') {
                consume();
                continue;
              }
              break;
            }
          }
          const close = consume();
          if (!close || close.kind !== 'punct' || close.value !== ')') return null;
          return { kind: 'call', name: tok.value, args };
        });
      }
      return { kind: 'ident', name: tok.value };
    }
    if (tok.kind === 'punct' && tok.value === '(') {
      return withDepth(() => {
        const inner = parseOr();
        if (!inner) return null;
        const close = consume();
        if (!close || close.kind !== 'punct' || close.value !== ')') return null;
        return inner;
      });
    }
    return null;
  };

  const root = parseOr();
  if (!root || pos !== tokens.length) return null;
  return root;
}

function ghIsTruthy(val: GhValue): boolean {
  if (val === null) return false;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0 && !Number.isNaN(val);
  if (typeof val === 'string') return val.length > 0;
  return true;
}

function ghToNumber(val: GhValue): number {
  if (val === null) return 0;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'number') return val;
  if (typeof val === 'string') {
    const t = val.trim();
    if (t === '') return 0;
    const n = Number(t);
    return Number.isNaN(n) ? NaN : n;
  }
  return NaN;
}

function ghToString(val: GhValue): string {
  if (val === null) return '';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number') return Number.isNaN(val) ? 'NaN' : String(val);
  if (typeof val === 'string') return val;
  return '';
}

function ghEqual(a: GhValue, b: GhValue): boolean {
  if (typeof a === typeof b) {
    if (a === null || b === null) return a === b;
    if (typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase();
    if (typeof a === 'boolean' || typeof a === 'number') return a === b;
    return a === b;
  }
  if (Array.isArray(a) || Array.isArray(b)) return false;
  if ((a && typeof a === 'object') || (b && typeof b === 'object')) return false;
  return ghToNumber(a) === ghToNumber(b);
}

function ghCompare(op: '<' | '<=' | '>' | '>=', a: GhValue, b: GhValue): boolean {
  if (typeof a === 'string' && typeof b === 'string') {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    if (op === '<') return la < lb;
    if (op === '<=') return la <= lb;
    if (op === '>') return la > lb;
    return la >= lb;
  }
  const na = ghToNumber(a);
  const nb = ghToNumber(b);
  if (Number.isNaN(na) || Number.isNaN(nb)) return false;
  if (op === '<') return na < nb;
  if (op === '<=') return na <= nb;
  if (op === '>') return na > nb;
  return na >= nb;
}

function formatConstRepr(val: GhValue): string {
  if (val === null) return 'null';
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  if (typeof val === 'string') return `'${val.toLowerCase().replaceAll("'", "''")}'`;
  return JSON.stringify(val);
}

function evalToRepr(v: EvalValue): string {
  return v.kind === 'const' ? formatConstRepr(v.value) : v.repr;
}

function extractStaticPath(node: ExprNode, env: ExprEvalEnv): string[] | null {
  if (node.kind === 'ident') return [node.name.toLowerCase()];
  if (node.kind === 'member') {
    const base = extractStaticPath(node.object, env);
    return base ? [...base, node.prop.toLowerCase()] : null;
  }
  if (node.kind === 'index') {
    const base = extractStaticPath(node.object, env);
    if (!base) return null;
    const idx = evalGhNode(node.index, env, false);
    if (idx.kind === 'const' && (typeof idx.value === 'string' || typeof idx.value === 'number')) {
      return [...base, String(idx.value).toLowerCase()];
    }
    return null;
  }
  return null;
}

function resolveEnvPath(path: string[], env: ExprEvalEnv): EvalValue | null {
  if (path.length === 2 && path[0] === 'github' && path[1] === 'event_name') {
    return { kind: 'const', value: env.eventName };
  }
  if (path.length === 3 && path[0] === 'github' && path[1] === 'event' && path[2] === 'schedule') {
    if (env.eventName === 'workflow_dispatch') return { kind: 'const', value: null };
    if (env.scheduleCron !== null) return { kind: 'const', value: env.scheduleCron };
    if (env.scheduleHasCron) return { kind: 'sym', repr: 'github.event.schedule' };
    return { kind: 'const', value: null };
  }
  if (path.length === 2 && path[0] === 'inputs') {
    if (env.eventName === 'schedule' || !env.inputsTyped) return { kind: 'const', value: null };
    return { kind: 'const', value: env.inputsTyped.get(path[1]!) ?? null };
  }
  if (path.length === 4 && path[0] === 'github' && path[1] === 'event' && path[2] === 'inputs') {
    if (env.eventName === 'schedule' || !env.inputsRaw) return { kind: 'const', value: null };
    return { kind: 'const', value: env.inputsRaw.get(path[3]!) ?? null };
  }
  return null;
}

function evalGhNode(node: ExprNode, env: ExprEvalEnv, boolCtx: boolean): EvalValue {
  if (node.kind === 'lit') {
    return { kind: 'const', value: boolCtx ? ghIsTruthy(node.value) : node.value };
  }

  if (node.kind === 'ident' || node.kind === 'member' || node.kind === 'index') {
    const path = extractStaticPath(node, env);
    if (path) {
      const resolved = resolveEnvPath(path, env);
      if (resolved) {
        if (resolved.kind === 'const' && boolCtx) {
          return { kind: 'const', value: ghIsTruthy(resolved.value) };
        }
        return resolved;
      }
      return { kind: 'sym', repr: path.join('.') };
    }
    if (node.kind === 'member') {
      const obj = evalGhNode(node.object, env, false);
      if (obj.kind === 'const' && obj.value && typeof obj.value === 'object' && !Array.isArray(obj.value)) {
        const hit = Object.entries(obj.value).find(([k]) => k.toLowerCase() === node.prop.toLowerCase());
        const val = hit ? hit[1] : null;
        return { kind: 'const', value: boolCtx ? ghIsTruthy(val) : val };
      }
      return { kind: 'sym', repr: `${evalToRepr(obj)}.${node.prop.toLowerCase()}` };
    }
    if (node.kind === 'index') {
      const obj = evalGhNode(node.object, env, false);
      const idx = evalGhNode(node.index, env, false);
      if (obj.kind === 'const' && idx.kind === 'const') {
        if (Array.isArray(obj.value) && typeof idx.value === 'number') {
          const val = obj.value[idx.value] ?? null;
          return { kind: 'const', value: boolCtx ? ghIsTruthy(val) : val };
        }
        if (obj.value && typeof obj.value === 'object' && !Array.isArray(obj.value)) {
          const key = ghToString(idx.value).toLowerCase();
          const hit = Object.entries(obj.value).find(([k]) => k.toLowerCase() === key);
          const val = hit ? hit[1] : null;
          return { kind: 'const', value: boolCtx ? ghIsTruthy(val) : val };
        }
      }
      return { kind: 'sym', repr: `${evalToRepr(obj)}[${evalToRepr(idx)}]` };
    }
    return { kind: 'sym', repr: node.name.toLowerCase() };
  }

  if (node.kind === 'unary') {
    const arg = evalGhNode(node.arg, env, true);
    if (arg.kind === 'const') return { kind: 'const', value: !ghIsTruthy(arg.value) };
    return { kind: 'sym', repr: `!(${arg.repr})` };
  }

  if (node.kind === 'call') {
    const fn = node.name.toLowerCase();
    const args = node.args.map(a => evalGhNode(a, env, false));
    if (fn === 'fromjson' && args.length === 1 && args[0]!.kind === 'const' && typeof args[0]!.value === 'string') {
      try {
        const parsed = JSON.parse(args[0]!.value) as GhValue;
        return { kind: 'const', value: boolCtx ? ghIsTruthy(parsed) : parsed };
      } catch {
        // Fall through to symbolic call representation.
      }
    }
    if (fn === 'contains' && args.length === 2 && args[0]!.kind === 'const' && args[1]!.kind === 'const') {
      const search = args[0]!.value;
      const item = args[1]!.value;
      const res = Array.isArray(search)
        ? search.some(el => ghEqual(el, item))
        : ghToString(search).toLowerCase().includes(ghToString(item).toLowerCase());
      return { kind: 'const', value: res };
    }
    if ((fn === 'startswith' || fn === 'endswith') && args.length === 2 && args[0]!.kind === 'const' && args[1]!.kind === 'const') {
      const a = ghToString(args[0]!.value).toLowerCase();
      const b = ghToString(args[1]!.value).toLowerCase();
      return { kind: 'const', value: fn === 'startswith' ? a.startsWith(b) : a.endsWith(b) };
    }
    return { kind: 'sym', repr: `${fn}(${args.map(evalToRepr).join(',')})` };
  }

  if (node.kind === 'binary') {
    if (node.op === '&&' || node.op === '||') {
      const left = evalGhNode(node.left, env, boolCtx);
      const right = evalGhNode(node.right, env, boolCtx);
      if (boolCtx) {
        if (node.op === '&&') {
          if (left.kind === 'const') return ghIsTruthy(left.value) ? right : { kind: 'const', value: false };
          if (right.kind === 'const') return ghIsTruthy(right.value) ? left : { kind: 'const', value: false };
          return { kind: 'sym', repr: `(${left.repr}&&${right.repr})` };
        }
        if (left.kind === 'const') return ghIsTruthy(left.value) ? { kind: 'const', value: true } : right;
        if (right.kind === 'const') return ghIsTruthy(right.value) ? { kind: 'const', value: true } : left;
        return { kind: 'sym', repr: `(${left.repr}||${right.repr})` };
      }
      if (node.op === '&&') {
        if (left.kind === 'const') return ghIsTruthy(left.value) ? right : left;
        return { kind: 'sym', repr: `(${evalToRepr(left)}&&${evalToRepr(right)})` };
      }
      if (left.kind === 'const') return ghIsTruthy(left.value) ? left : right;
      return { kind: 'sym', repr: `(${evalToRepr(left)}||${evalToRepr(right)})` };
    }

    const left = evalGhNode(node.left, env, false);
    const right = evalGhNode(node.right, env, false);
    if (left.kind === 'const' && right.kind === 'const') {
      if (node.op === '==') return { kind: 'const', value: ghEqual(left.value, right.value) };
      if (node.op === '!=') return { kind: 'const', value: !ghEqual(left.value, right.value) };
      return { kind: 'const', value: ghCompare(node.op, left.value, right.value) };
    }
    return { kind: 'sym', repr: `(${evalToRepr(left)}${node.op}${evalToRepr(right)})` };
  }

  return { kind: 'sym', repr: 'unknown' };
}

function isPureDedupGuardJob(
  jobId: string,
  jobObj: Record<string, unknown>,
  allJobs: Record<string, unknown>,
): boolean {
  if (!/^(?:schedule[-_]?)?guard$|^dedup(?:e)?[-_]?guard$|^check[-_]?schedule[-_]?dup/i.test(jobId)) {
    return false;
  }
  const outputs = jobObj.outputs;
  if (!outputs || typeof outputs !== 'object' || Array.isArray(outputs) || Object.keys(outputs).length === 0) {
    return false;
  }
  const steps = Array.isArray(jobObj.steps) ? jobObj.steps : [];
  const checksDispatch = steps.some(step => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return false;
    const s = step as Record<string, unknown>;
    return (typeof s.run === 'string' && /workflow_dispatch/i.test(s.run))
      || (typeof s.uses === 'string' && /workflow_dispatch/i.test(s.uses));
  });
  if (!checksDispatch) return false;

  const targetLower = jobId.toLowerCase();
  const outputRefPattern = new RegExp(`\\bneeds\\.${jobId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.outputs\\.`, 'i');
  for (const [otherId, rawOther] of Object.entries(allJobs)) {
    if (otherId.toLowerCase() === targetLower) continue;
    if (!rawOther || typeof rawOther !== 'object' || Array.isArray(rawOther)) continue;
    const other = rawOther as Record<string, unknown>;
    const needs = Array.isArray(other.needs)
      ? other.needs.map(n => String(n).toLowerCase())
      : typeof other.needs === 'string'
        ? [other.needs.toLowerCase()]
        : [];
    if (needs.includes(targetLower)) return true;
    if (typeof other.if === 'string' && outputRefPattern.test(other.if)) return true;
  }
  return false;
}

const EVENT_OR_INPUT_REF_PATTERN = /\b(?:event_name|inputs)\b|github\s*(?:\.\s*event\b|\[\s*['"]event)/i;

function detectEventBranchMismatchJobs(
  root: Record<string, unknown>,
  onObj: Record<string, unknown>,
  crons: readonly string[],
): EventBranchMismatchJob[] {
  const jobsNode = root.jobs;
  if (!jobsNode || typeof jobsNode !== 'object' || Array.isArray(jobsNode)) return [];
  const allJobs = jobsNode as Record<string, unknown>;
  const defaults = extractWorkflowDispatchInputDefaults(onObj);
  const scheduleEnv: ExprEvalEnv = {
    eventName: 'schedule',
    scheduleCron: crons.length === 1 ? crons[0]! : null,
    scheduleHasCron: crons.length > 0,
    inputsTyped: null,
    inputsRaw: null,
  };
  const dispatchEnv: ExprEvalEnv = {
    eventName: 'workflow_dispatch',
    scheduleCron: null,
    scheduleHasCron: false,
    inputsTyped: defaults.typed,
    inputsRaw: defaults.rawStrings,
  };

  const mismatches: EventBranchMismatchJob[] = [];
  for (const [jobId, rawJob] of Object.entries(allJobs)) {
    if (!rawJob || typeof rawJob !== 'object' || Array.isArray(rawJob)) continue;
    const job = rawJob as Record<string, unknown>;
    if (typeof job.if !== 'string') continue;
    const rawIf = job.if.trim();
    if (!rawIf || !EVENT_OR_INPUT_REF_PATTERN.test(rawIf)) continue;

    const jobName = typeof job.name === 'string' && job.name.trim()
      ? job.name.trim().slice(0, 120)
      : jobId;

    const ast = parseGhExpression(rawIf);
    if (!ast) {
      // Fail-closed when a job's `if:` explicitly branches on github.event_name / github.event.schedule
      // with syntax we cannot safely prove equivalent.
      if (/\b(?:event_name|event\.schedule)\b/i.test(rawIf) && !isPureDedupGuardJob(jobId, job, allJobs)) {
        mismatches.push({ job_id: jobId, job_name: jobName, kind: 'event_divergent' });
      }
      continue;
    }

    const schedEval = evalGhNode(ast, scheduleEnv, true);
    const dispEval = evalGhNode(ast, dispatchEnv, true);
    const same = schedEval.kind === 'const' && dispEval.kind === 'const'
      ? ghIsTruthy(schedEval.value) === ghIsTruthy(dispEval.value)
      : schedEval.kind === 'sym' && dispEval.kind === 'sym' && schedEval.repr === dispEval.repr;
    if (same) continue;

    let kind: EventBranchMismatchKind;
    if (dispEval.kind === 'const' && !ghIsTruthy(dispEval.value)) {
      kind = 'schedule_only';
    } else if (schedEval.kind === 'const' && !ghIsTruthy(schedEval.value)) {
      kind = 'dispatch_only';
    } else {
      kind = 'event_divergent';
    }

    if (kind === 'schedule_only' && isPureDedupGuardJob(jobId, job, allJobs)) continue;
    mismatches.push({ job_id: jobId, job_name: jobName, kind });
  }

  mismatches.sort((a, b) => a.job_id.localeCompare(b.job_id, 'en'));
  return mismatches;
}

const MISMATCH_KIND_LABELS: Record<EventBranchMismatchKind, string> = {
  schedule_only: '仅 schedule 运行',
  dispatch_only: '仅无参 dispatch 运行',
  event_divergent: '条件不一致',
};

export function formatEventBranchMismatchJobs(jobs: readonly EventBranchMismatchJob[]): string {
  if (!jobs.length) return '';
  const shown = jobs.slice(0, 4).map(j => `${j.job_id}（${MISMATCH_KIND_LABELS[j.kind] || '条件不一致'}）`);
  return jobs.length > 4 ? `${shown.join('、')} 等 ${jobs.length} 个 job` : shown.join('、');
}

export function parseEventBranchMismatchJobsJson(raw: unknown): EventBranchMismatchJob[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: EventBranchMismatchJob[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const jobId = typeof obj.job_id === 'string' ? obj.job_id.trim() : '';
      if (!jobId) continue;
      const jobName = typeof obj.job_name === 'string' && obj.job_name.trim() ? obj.job_name.trim() : jobId;
      const kind: EventBranchMismatchKind = obj.kind === 'schedule_only' || obj.kind === 'dispatch_only' || obj.kind === 'event_divergent'
        ? obj.kind
        : 'event_divergent';
      out.push({ job_id: jobId, job_name: jobName, kind });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Parses a `.github/workflows/*.yml` file from the trusted default branch.
 * Returns null if the workflow does not declare `on.schedule`.
 */
export function parseScheduledWorkflowYaml(workflowPath: string, rawYaml: string): ParsedScheduledWorkflow | null {
  const normalizedPath = normalizeGuardWorkflowPath(workflowPath);
  if (!normalizedPath) return null;
  const basename = workflowBasename(normalizedPath);

  let doc: unknown;
  try {
    doc = parse(rawYaml);
  } catch (error) {
    // Only surface YAML parse errors for files that appear to declare a schedule trigger.
    if (/^\s*schedule\s*:/m.test(rawYaml)) {
      return {
        workflow_path: normalizedPath,
        workflow_basename: basename,
        workflow_name: basename,
        crons: [],
        invalid_crons: [],
        has_workflow_dispatch: false,
        required_inputs_missing_default: [],
        event_branch_mismatch_jobs: [],
        has_concurrency: false,
        concurrency_group: null,
        cancel_in_progress: 'unset',
        concurrency_queue: 'unset',
        has_schedule_guard: false,
        parse_error: String((error as Error)?.message || 'YAML parse failed').slice(0, 240),
      };
    }
    return null;
  }

  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const root = doc as Record<string, unknown>;
  const onNode = Object.prototype.hasOwnProperty.call(root, 'on')
    ? root.on
    : Object.prototype.hasOwnProperty.call(root, 'true')
      ? root.true
      : undefined;
  if (!onNode || typeof onNode !== 'object' || Array.isArray(onNode)) return null;
  const onObj = onNode as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(onObj, 'schedule')) return null;

  const scheduleRaw = onObj.schedule;
  const crons: string[] = [];
  const seenCrons = new Set<string>();
  const invalidCrons: string[] = [];
  if (Array.isArray(scheduleRaw)) {
    for (const item of scheduleRaw) {
      const expr = typeof item === 'string'
        ? item.trim()
        : item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>).cron === 'string'
          ? String((item as Record<string, unknown>).cron).trim()
          : '';
      if (!expr) {
        invalidCrons.push('(empty)');
        continue;
      }
      if (parseActionsCron(expr)) {
        if (!seenCrons.has(expr)) {
          seenCrons.add(expr);
          crons.push(expr);
        }
      } else {
        invalidCrons.push(expr);
      }
    }
  } else if (scheduleRaw != null) {
    invalidCrons.push(String(scheduleRaw).slice(0, 120));
  }

  // Only workflows with at least one schedule entry (valid or invalid) are returned.
  if (!crons.length && !invalidCrons.length) return null;

  const hasWorkflowDispatch = Object.prototype.hasOwnProperty.call(onObj, 'workflow_dispatch');
  const requiredMissingDefault: string[] = [];
  if (hasWorkflowDispatch) {
    const wdNode = onObj.workflow_dispatch;
    if (wdNode && typeof wdNode === 'object' && !Array.isArray(wdNode)) {
      const inputsNode = (wdNode as Record<string, unknown>).inputs;
      if (inputsNode && typeof inputsNode === 'object' && !Array.isArray(inputsNode)) {
        for (const [inputName, inputDef] of Object.entries(inputsNode as Record<string, unknown>)) {
          if (isInputRequired(inputDef) && !hasValidInputDefault(inputDef)) {
            requiredMissingDefault.push(inputName);
          }
        }
      }
    }
  }
  requiredMissingDefault.sort((a, b) => a.localeCompare(b, 'en'));

  const eventBranchMismatchJobs = hasWorkflowDispatch
    ? detectEventBranchMismatchJobs(root, onObj, crons)
    : [];

  const concurrency = parseConcurrency(root);
  const name = typeof root.name === 'string' && root.name.trim() ? root.name.trim().slice(0, 160) : basename;

  return {
    workflow_path: normalizedPath,
    workflow_basename: basename,
    workflow_name: name,
    crons,
    invalid_crons: invalidCrons,
    has_workflow_dispatch: hasWorkflowDispatch,
    required_inputs_missing_default: requiredMissingDefault,
    event_branch_mismatch_jobs: eventBranchMismatchJobs,
    has_concurrency: concurrency.has_concurrency,
    concurrency_group: concurrency.concurrency_group,
    cancel_in_progress: concurrency.cancel_in_progress,
    concurrency_queue: concurrency.concurrency_queue,
    has_schedule_guard: detectScheduleGuard(root),
    parse_error: null,
  };
}

/** Builds repository-side configuration recommendations for a discovered scheduled workflow. */
export function buildWorkflowRecommendations(wf: Pick<
  ParsedScheduledWorkflow,
  'parse_error' | 'crons' | 'invalid_crons' | 'has_workflow_dispatch' | 'required_inputs_missing_default' | 'event_branch_mismatch_jobs' | 'has_concurrency' | 'cancel_in_progress' | 'concurrency_queue' | 'has_schedule_guard'
>): WorkflowRecommendation[] {
  const out: WorkflowRecommendation[] = [];
  if (wf.parse_error) {
    out.push({
      code: 'invalid_yaml',
      severity: 'warn',
      message: `工作流 YAML 解析失败：${wf.parse_error}。修复语法后将在下次扫描自动纳管。`,
    });
    return out;
  }
  if (!wf.crons.length && wf.invalid_crons.length) {
    out.push({
      code: 'invalid_cron',
      severity: 'warn',
      message: `未能解析有效的 5 段 UTC Cron（无效项：${wf.invalid_crons.join(', ')}）。`,
    });
  }
  if (!wf.has_workflow_dispatch) {
    out.push({
      code: 'missing_workflow_dispatch',
      severity: 'warn',
      message: '未声明 on.workflow_dispatch，控制面无法在延迟时自动补触发；建议在 workflow 的 on: 下补充 workflow_dispatch:。',
    });
  } else if (wf.required_inputs_missing_default.length) {
    out.push({
      code: 'required_inputs_missing_default',
      severity: 'warn',
      message: `workflow_dispatch.inputs 存在无默认值的必填项（${wf.required_inputs_missing_default.join('、')}），已自动跳过以避免 HTTP 422；补充默认值或改为非必填后将自动纳管。`,
    });
  } else if (wf.event_branch_mismatch_jobs.length) {
    out.push({
      code: 'event_branch_mismatch',
      severity: 'warn',
      message: `检测到 schedule 与无参 workflow_dispatch 会执行不同的 job（${formatEventBranchMismatchJobs(wf.event_branch_mismatch_jobs)}），已自动跳过补触发与迟到取消以防误触发；如需纳管，请让无参 workflow_dispatch 与 schedule 命中相同 job，或拆分无参定时专用 workflow。`,
    });
  }
  if (wf.cancel_in_progress === 'true' || wf.cancel_in_progress === 'expression') {
    out.push({
      code: 'concurrency_cancel_in_progress_true',
      severity: 'warn',
      message: '检测到 concurrency.cancel-in-progress 为 true 或表达式：迟到的 schedule 运行入队时可能抢占取消 LaunchPad 补触发的运行。控制面安全取消机制会放行迟到 run 防双杀，但仍建议改为 cancel-in-progress: false 避免前一次运行白跑。',
    });
  } else if (!wf.has_concurrency) {
    out.push({
      code: 'concurrency_missing',
      severity: 'info',
      message: '建议补充顶层 concurrency（并设 cancel-in-progress: false），避免迟到 schedule 与补触发运行并发冲突或抢占。',
    });
  }
  // Checked on its own, not in the chain above: GitHub rejects `queue: max` together with `cancel-in-progress: true`, and
  // both problems are reported.
  if (wf.concurrency_queue === 'max' || wf.concurrency_queue === 'expression') {
    out.push({
      code: 'concurrency_queue_max',
      severity: 'warn',
      message: '检测到 concurrency.queue 为 max 或表达式：等待中的运行全部保留（最多 100 个），不会被更新的运行顶掉；单次运行耗时超过定时周期时会越积越多，排在前面的运行测的是几天前的代码。'
        + '周期性、只需测最新一次的 workflow（nightly、每日检查、报告）建议去掉 queue: max，保留默认的「最多一个在等，新的顶掉旧的」，并按分支分组、设 cancel-in-progress: false。'
        + 'queue: max 只适合每次都必须执行的流程，例如部署、发布、改状态的任务。',
    });
  }
  if (
    !wf.has_schedule_guard
    && wf.has_workflow_dispatch
    && !wf.required_inputs_missing_default.length
    && !wf.event_branch_mismatch_jobs.length
  ) {
    out.push({
      code: 'schedule_guard_recommended',
      severity: 'info',
      message: '可选增强：在首步增加轻量 guard job（当 event_name == schedule 且本周期已有成功的 workflow_dispatch 时跳过后续 job），与控制面安全取消形成仓库侧 + 控制面双层防重复。',
    });
  }
  return out;
}
