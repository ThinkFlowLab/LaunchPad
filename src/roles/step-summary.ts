import { ROLE_EVENT_TEXT_PREVIEW_CHARS } from '../storage/history-bodies.js';

const COMMAND_TOOL_NAMES = new Set(['run_command', 'bash', 'command', 'execute_command']);
const CONTROL_PLANE_TOOL_NAMES = new Set([
  'submit_acceptance', 'acceptance', 'submit_role_result', 'submit_delivery', 'nominate_delivery', 'finish_coordination',
  'delegate_role', 'delegate_roles', 'plan_task', 'submit_report', 'post_review', 'create_pull_request', 'finish_review',
  'push_bot_branch', 'merge_pull_request', 'submit_followup_plan', 'submit_retry_decision', 'read_task_record',
  'read_task_history', 'read_evidence', 'read_related_artifact', 'read_tool_result', 'manage_task', 'create_task',
  'grant_writes', 'subscribe_event', 'cancel_event_subscription', 'github_read', 'github_search', 'read_job_log',
  'download_artifact', 'fetch_github_media', 'record_progress', 'search_project_memory', 'read_project_memory',
  'remember_project_memory', 'submit_feedback', 'acceptance_review',
]);

export function stepTimeMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  return Date.parse(String(value ?? ''));
}

function isCommandToolName(name: unknown): boolean {
  return COMMAND_TOOL_NAMES.has(String(name ?? '').toLowerCase());
}

export interface RunStepSummary {
  steps: number;
  tools: number;
  commands: number;
  has_error: boolean;
}

export function emptyStepSummary(): RunStepSummary {
  return { steps: 0, tools: 0, commands: 0, has_error: false };
}

// Both compact metadata and expanded history steps feed the same counters and matching rules.
type HistoryStep = Readonly<Record<string, any>>;

export function summarizeHistorySteps(steps: readonly HistoryStep[]): RunStepSummary {
  const summary = emptyStepSummary();
  for (const step of steps) {
    const kind = String(step?.kind ?? '');
    if (kind === 'tool') {
      summary.steps++;
      if (isCommandToolName(step.tool)) summary.commands++;
      else if (step.tool) summary.tools++;
      if (step.status === 'error') summary.has_error = true;
    } else if (kind === 'model') {
      summary.steps++;
      if (step.status === 'error') summary.has_error = true;
    } else if (['role_result', 'nomination', 'acceptance', 'event'].includes(kind)) {
      summary.steps++;
      if (step.status === 'error') summary.has_error = true;
    }
  }
  return summary;
}

export interface MergeLogStep {
  type: 'tool' | 'model';
  name: string;
  callId: string | null;
  atMs: number;
  args: unknown;
  command: string | null;
  path: string | null;
  content: string;
  failed: boolean;
  isCommand: boolean;
  truncated: boolean;
  textMissing: boolean;
  argsMissing: boolean;
  textHash?: string | null;
  rowIds: string[];
}

function isHistoryModelRequestStep(step: HistoryStep): boolean {
  if (step?.kind !== 'model') return false;
  if (step.model_request === true) return true;
  if (step.input_missing === true) return false;
  return !!(String(step.input_source ?? '').startsWith('model_requests:')
    || String(step.output_source ?? '').startsWith('model_requests:')
    || step.input_omitted === true || step.output_omitted === true
    || step.body_omitted === true || !!step.model);
}

/** Count unmatched logs, returning all source row IDs for each log already covered by history. */
export function mergeLogStepsIntoSummary(
  historySteps: readonly HistoryStep[], logs: readonly MergeLogStep[],
): { summary: RunStepSummary; matchedLogIds: string[] } {
  const summary = summarizeHistorySteps(historySteps);
  if (!logs.length) return { summary, matchedLogIds: [] };
  const matchedLogIds = new Set<string>();
  const markMatched = (entry: MergeLogStep) => {
    for (const id of entry.rowIds) matchedLogIds.add(String(id));
  };
  const toolCandidates = historySteps.filter(step => step?.kind === 'tool').map(step => ({ step, matched: false }));
  const modelCandidates = historySteps.filter(step => step?.kind === 'model').map(step => ({ step, matched: false, request: isHistoryModelRequestStep(step) }));
  const normalize = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim();
  const matchTool = (entry: MergeLogStep) => {
    const logName = entry.isCommand ? 'run_command' : (entry.name || 'tool');
    const logCommand = entry.isCommand ? (entry.command || '').trim() : (entry.command || '').trim() || null;
    const logPath = entry.path || null;
    for (const candidate of toolCandidates) {
      if (candidate.matched) continue;
      const step = candidate.step;
      const tool = String(step.tool || '');
      if (!tool) continue;
      const rawStepCallId = step.call_id ?? step.callId ?? null;
      const stepCallId = rawStepCallId !== null && rawStepCallId !== undefined && String(rawStepCallId) ? String(rawStepCallId) : null;
      if (entry.callId && stepCallId) {
        if (entry.callId === stepCallId) { candidate.matched = true; return true; }
        if (!(step.transport === 'mailbox' || CONTROL_PLANE_TOOL_NAMES.has(tool))) continue;
      }
      const sameName = tool === logName || (isCommandToolName(tool) && (isCommandToolName(logName) || entry.isCommand));
      if (!sameName) continue;
      const hArgs = step.arguments && typeof step.arguments === 'object' ? step.arguments : {};
      const hCommand = typeof hArgs.command === 'string' && hArgs.command ? hArgs.command.trim() : null;
      if (logCommand && hCommand) {
        if (logCommand === hCommand) { candidate.matched = true; return true; }
        continue;
      }
      const hPath = typeof hArgs.path === 'string' && hArgs.path ? hArgs.path.trim() : null;
      if (logPath && hPath) {
        if (logPath.trim() === hPath) { candidate.matched = true; return true; }
        continue;
      }
      const ht = stepTimeMs(step.created_at);
      if (!Number.isNaN(entry.atMs) && !Number.isNaN(ht)) {
        const argsUnavailable = entry.argsMissing || entry.truncated || !logCommand && !logPath || !hCommand && !hPath;
        const limit = argsUnavailable ? 60000 : (entry.callId ? 15000 : 5000);
        if (Math.abs(entry.atMs - ht) <= limit) { candidate.matched = true; return true; }
        continue;
      }
      if (!logCommand && !logPath && !hCommand && !hPath) { candidate.matched = true; return true; }
    }
    return false;
  };
  const modelTextsMatch = (text: string, hText: string, allowSubstring: boolean) => {
    if (text === hText) return true;
    if (allowSubstring && (text.includes(hText) || hText.includes(text))) return true;
    const compactText = text.replace(/\s+/g, ''), compactHistory = hText.replace(/\s+/g, '');
    if (!compactText || !compactHistory) return false;
    if (compactText === compactHistory) return true;
    return allowSubstring && (compactText.includes(compactHistory) || compactHistory.includes(compactText));
  };
  const matchModel = (entry: MergeLogStep) => {
    const text = normalize(entry.content);
    const timeDeltaFor = (step: HistoryStep) => {
      const ht = stepTimeMs(step.created_at);
      return Number.isNaN(entry.atMs) || Number.isNaN(ht) ? null : Math.abs(entry.atMs - ht);
    };
    const tryMessage = (candidate: { step: HistoryStep; matched: boolean }) => {
      if (candidate.matched) return false;
      const step = candidate.step;
      const hText = normalize(step.output_preview ?? (typeof step.output === 'string' ? step.output : ''));
      const timeDelta = timeDeltaFor(step);
      const stepHash = typeof step.output_text_hash === 'string' && step.output_text_hash ? step.output_text_hash : null;
      if (stepHash && entry.textHash) {
        if (stepHash !== entry.textHash) return false;
        if (timeDelta !== null && timeDelta > 60000) return false;
        candidate.matched = true;
        return true;
      }
      if (text && hText) {
        const allowSubstring = text.length < ROLE_EVENT_TEXT_PREVIEW_CHARS && hText.length < ROLE_EVENT_TEXT_PREVIEW_CHARS;
        if (!modelTextsMatch(text, hText, allowSubstring)) return false;
        if (timeDelta !== null && timeDelta > 60000) return false;
      } else if (!text && hText) {
        // A task_logs row over 2 KiB keeps only a payload header in SQL; its model text is in content_ref and is not
        // read on the detail/summary path. Fall back to a one-to-one time match so the duplicate model step is not
        // counted twice. A genuinely short, empty model log still has textMissing=false and does not match.
        if (!entry.textMissing) return false;
        if (timeDelta !== null && timeDelta > 60000) return false;
      } else if (text && !hText) {
        const previewMissing = step.body_omitted === true || step.input_missing === true
          || (step.output_preview == null && step.output == null);
        if (!previewMissing) return false;
        if (timeDelta !== null && timeDelta > 60000) return false;
      } else if (!hText) {
        if (timeDelta !== null && timeDelta > 60000) return false;
      } else return false;
      candidate.matched = true;
      return true;
    };
    // A model_request step is matched one-to-one by request time. Its response preview may join multiple text blocks
    // differently from the compact task_log (e.g. newline vs concatenated), and reading snapshots on the detail path is
    // forbidden; the frontend applies the same time rule for request steps.
    for (const candidate of modelCandidates) {
      if (candidate.matched || !candidate.request) continue;
      const timeDelta = timeDeltaFor(candidate.step);
      if (timeDelta !== null && timeDelta > 60000) continue;
      candidate.matched = true;
      return true;
    }
    for (const candidate of modelCandidates) {
      if (candidate.request) continue;
      if (tryMessage(candidate)) return true;
    }
    return false;
  };
  for (const entry of logs) {
    if (entry.type === 'model') {
      if (matchModel(entry)) markMatched(entry);
      else summary.steps++;
      continue;
    }
    if (matchTool(entry)) {
      markMatched(entry);
      continue;
    }
    summary.steps++;
    if (entry.isCommand || isCommandToolName(entry.name)) summary.commands++;
    else if (entry.name) summary.tools++;
    if (entry.failed) summary.has_error = true;
  }
  return { summary, matchedLogIds: [...matchedLogIds] };
}
