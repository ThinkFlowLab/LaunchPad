import { configuredRedactor, publicText } from '../core/redaction.js';
import { HttpError, type Json } from '../core/security.js';
import { TaskError } from '../agent/common.js';
import type { Row, Store } from '../storage/database.js';
import { attachExternalLinks, externalLinkFacts } from '../tasks/external-links.js';
import { formatTaskTitle, summarizeTaskTitle } from '../tasks/summary.js';
import { oldRows } from '../tasks/repo/shape.js';
import { readTaskScriptSelfHealNotification } from '../triggers/script-assist.js';

export interface DeliveryLink {
  kind: 'pr' | 'issue';
  number: number | null;
  url: string;
  title?: string | null;
  state?: string | null;
  source: string;
}

export interface TaskDeliveryLinks {
  pull_requests: DeliveryLink[];
  issues: DeliveryLink[];
  primary_pr: DeliveryLink | null;
  primary_issue: DeliveryLink | null;
}

export interface ServiceTaskSourceRef {
  kind: 'group_message' | 'group_schedule' | 'task_result' | 'unknown';
  message_id?: string;
  sender_id?: string;
  sender_name?: string;
  parent_id?: string;
  reply_to_message_id?: string;
  root_id?: string;
  thread_id?: string;
  visible_in_ledger?: boolean;
  schedule_run_id?: string;
  schedule_name?: string | null;
}

export interface ServiceTaskCallbackInput {
  store: Store;
  task: Row;
  origin?: string;
  previousReports: number;
  previousPostedReports: number;
  sourceRef: ServiceTaskSourceRef | null;
}

export const MAX_SERVICE_TASK_CALLBACK_ATTEMPTS = 2;

const REPO_PATH = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_REF_URL_SINGLE = /^(https?:\/\/[^/\s"'<>)\]]+\/[^/\s"'<>)\]]+\/[^/\s"'<>)\]]+)\/(pull|issues)\/([1-9]\d*)(?:[/?#].*)?$/i;
const GITHUB_REF_URL_GLOBAL = /https?:\/\/[^/\s"'<>)\]]+\/[^/\s"'<>)\]]+\/[^/\s"'<>)\]]+\/(pull|issues)\/[1-9]\d*/gi;

const STATUS_LABELS: Readonly<Record<string, string>> = {
  completed: '已完成',
  succeeded: '已完成',
  pr_opened: '已提交 PR',
  cancelled: '已取消',
  failed: '失败',
};

export function taskStatusLabel(status: unknown): string {
  const key = String(status ?? '');
  return STATUS_LABELS[key] ?? key;
}

function positiveInt(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function cleanText(value: unknown, max = 300): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function parseGithubRefUrl(raw: unknown): { kind: 'pr' | 'issue'; number: number; url: string } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/[),.;!?]+$/, '');
  const match = GITHUB_REF_URL_SINGLE.exec(trimmed);
  if (!match) return null;
  const segment = match[2]!.toLowerCase();
  const num = positiveInt(match[3]);
  if (!num) return null;
  return {
    kind: segment === 'pull' ? 'pr' : 'issue',
    number: num,
    url: `${match[1]}/${segment}/${num}`,
  };
}

function scanStringForRefs(raw: unknown): Array<{ kind: 'pr' | 'issue'; number: number; url: string }> {
  if (typeof raw !== 'string' || !raw.includes('http')) return [];
  const matches = raw.match(GITHUB_REF_URL_GLOBAL);
  if (!matches) return [];
  const found: Array<{ kind: 'pr' | 'issue'; number: number; url: string }> = [];
  for (const candidate of matches) {
    const parsed = parseGithubRefUrl(candidate);
    if (parsed) found.push(parsed);
  }
  return found;
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * Extracts all Pull Request and Issue delivery links associated with a task from:
 * - `tasks.result` (legacy `pr_url`/`report.pr_url`, generic `delivery`, `outputs`, `artifacts`, `pr_number`/`issue_number`)
 * - `github_writes` (`task:<id>` and `task:<id>:round:*` sent writes)
 * - `attachExternalLinks` (`bot_pull_requests`, `development_candidates`, `github_effects`, `input.bot_pr`, `input.target`, `tasks.object_number`, `board_objects`)
 * - `bot_pr_states` and non-PR `github_effects`
 */
export async function extractTaskDeliveryLinks(store: Store, task: Row, repoFullName?: string): Promise<TaskDeliveryLinks> {
  const fullName = repoFullName
    ?? (store.directory.project(String(task.repository_id))?.full_name as string | undefined)
    ?? '';
  const ghBase = REPO_PATH.test(fullName) ? `https://github.com/${fullName}` : null;

  const prs = new Map<string, DeliveryLink & { synthetic?: boolean }>();
  const issues = new Map<string, DeliveryLink & { synthetic?: boolean }>();
  const pendingPrNumbers = new Set<number>();
  const pendingIssueNumbers = new Set<number>();

  const upsert = (
    kind: 'pr' | 'issue',
    url: string,
    number: number | null,
    source: string,
    meta?: { title?: string | null; state?: string | null; synthetic?: boolean },
  ) => {
    const parsed = parseGithubRefUrl(url);
    const resolvedKind = parsed?.kind ?? kind;
    const resolvedNumber = number ?? parsed?.number ?? null;
    const resolvedUrl = parsed?.url ?? (typeof url === 'string' && /^https?:\/\//i.test(url.trim()) ? url.trim() : '');
    if (!resolvedUrl) return;
    const bucket = resolvedKind === 'pr' ? prs : issues;
    const key = resolvedNumber !== null ? `${resolvedKind}:${resolvedNumber}` : `url:${resolvedUrl.toLowerCase()}`;
    const existing = bucket.get(key);
    if (!existing) {
      bucket.set(key, {
        kind: resolvedKind,
        number: resolvedNumber,
        url: resolvedUrl,
        ...(meta?.title ? { title: meta.title } : {}),
        ...(meta?.state ? { state: meta.state } : {}),
        source,
        ...(meta?.synthetic ? { synthetic: true } : {}),
      });
      return;
    }
    if (existing.synthetic && !meta?.synthetic) {
      existing.url = resolvedUrl;
      existing.synthetic = false;
    }
    if (!existing.title && meta?.title) existing.title = meta.title;
    if (!existing.state && meta?.state) existing.state = meta.state;
  };

  const inspectUrl = (raw: unknown, fallbackKind: 'pr' | 'issue' | null, source: string, meta?: { number?: number | null; title?: string | null; state?: string | null }) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (/\/repos\/[^/\s]+\/[^/\s]+\/(pulls|issues)\//i.test(trimmed)) return;
    const parsed = parseGithubRefUrl(trimmed);
    if (parsed) {
      upsert(parsed.kind, parsed.url, meta?.number ?? parsed.number, source, meta);
      return;
    }
    if (fallbackKind && /^https?:\/\//i.test(trimmed)) {
      upsert(fallbackKind, trimmed, meta?.number ?? null, source, meta);
    }
  };

  const inspectObject = (obj: Record<string, unknown> | null, source: string) => {
    if (!obj) return;
    const prNumber = positiveInt(obj.pr_number);
    if (prNumber) pendingPrNumbers.add(prNumber);
    const issueNumber = positiveInt(obj.issue_number);
    if (issueNumber) pendingIssueNumbers.add(issueNumber);

    inspectUrl(obj.pr_url, 'pr', source, { number: prNumber, title: cleanText(obj.pr_title), state: cleanText(obj.pr_state, 32) });
    inspectUrl(obj.pull_request_url, 'pr', source, { number: prNumber });
    inspectUrl(obj.issue_url, 'issue', source, { number: issueNumber, title: cleanText(obj.issue_title), state: cleanText(obj.issue_state, 32) });
    inspectUrl(obj.html_url, null, source, { number: positiveInt(obj.number), title: cleanText(obj.title), state: cleanText(obj.state, 32) });
    inspectUrl(obj.url, null, source, { number: positiveInt(obj.number), title: cleanText(obj.title), state: cleanText(obj.state, 32) });

    const prObj = parseJsonObject(obj.pull_request);
    if (prObj) {
      const n = positiveInt(prObj.number) ?? prNumber;
      if (n) pendingPrNumbers.add(n);
      inspectUrl(prObj.html_url ?? prObj.url, 'pr', `${source}.pull_request`, { number: n, title: cleanText(prObj.title), state: cleanText(prObj.state, 32) });
    }
    const issueObj = parseJsonObject(obj.issue);
    if (issueObj) {
      const n = positiveInt(issueObj.number) ?? issueNumber;
      if (n) pendingIssueNumbers.add(n);
      inspectUrl(issueObj.html_url ?? issueObj.url, 'issue', `${source}.issue`, { number: n, title: cleanText(issueObj.title), state: cleanText(issueObj.state, 32) });
    }
    if (Array.isArray(obj.outputs)) {
      for (const item of obj.outputs) {
        if (typeof item === 'string') {
          for (const ref of scanStringForRefs(item)) upsert(ref.kind, ref.url, ref.number, `${source}.outputs`);
        } else {
          inspectObject(parseJsonObject(item), `${source}.outputs`);
        }
      }
    }
  };

  // 1. Structured fields in tasks.result
  const parsedResult = parseJsonObject(task.result);
  if (parsedResult) {
    inspectObject(parsedResult, 'result');
    inspectObject(parseJsonObject(parsedResult.report), 'result.report');
    if (typeof parsedResult.delivery === 'string') {
      for (const ref of scanStringForRefs(parsedResult.delivery)) upsert(ref.kind, ref.url, ref.number, 'result.delivery');
    } else {
      inspectObject(parseJsonObject(parsedResult.delivery), 'result.delivery');
    }
    if (Array.isArray(parsedResult.artifacts)) {
      for (const artifact of parsedResult.artifacts) {
        if (typeof artifact === 'string') {
          for (const ref of scanStringForRefs(artifact)) upsert(ref.kind, ref.url, ref.number, 'result.artifacts');
          continue;
        }
        const artObj = parseJsonObject(artifact);
        if (!artObj) continue;
        inspectObject(artObj, 'result.artifacts');
        for (const field of [artObj.path, artObj.reference, artObj.description]) {
          for (const ref of scanStringForRefs(field)) upsert(ref.kind, ref.url, ref.number, 'result.artifacts');
        }
      }
    }
  }

  // 2. Sent github_writes recorded under this task's publication scopes (indexed exact + range scan on github_writes_key).
  {
    const taskScope = 'task:' + String(task.id);
    const roundPrefix = taskScope + ':round:';
    const roundUpper = taskScope + ':round;';
    const writes = oldRows(await store.pg.sql`SELECT method,path,html_url,response FROM github_writes
      WHERE state='sent' AND (scope=${taskScope} OR (scope>=${roundPrefix} AND scope<${roundUpper}))
      ORDER BY scope<>${taskScope},seq`);
    const isPrimaryWrite = (row: Row): boolean => {
      const method = String(row.method ?? '').toUpperCase();
      const path = String(row.path ?? '').trim();
      return (method === 'POST' && (path === '/pulls' || path === '/issues'))
        || (method === 'PATCH' && /^\/(pulls|issues)\/\d+$/.test(path));
    };
    const orderedWrites = [
      ...writes.filter(isPrimaryWrite),
      ...writes.filter(row => !isPrimaryWrite(row)),
    ];
    for (const row of orderedWrites) {
      const resp = parseJsonObject(row.response);
      const path = String(row.path ?? '').trim();
      const fallbackKind = path.startsWith('/pulls') ? 'pr' : path.startsWith('/issues') ? 'issue' : null;
      const meta = {
        number: positiveInt(resp?.number),
        title: cleanText(resp?.title),
        state: cleanText(resp?.state, 32),
      };
      if (row.html_url) inspectUrl(row.html_url, fallbackKind, 'github_writes', meta);
      if (resp?.html_url) inspectUrl(resp.html_url, fallbackKind, 'github_writes', meta);
    }
  }

  // 3. Authoritative task external links (bot_pull_requests, development_candidates, github_effects pull_request, input.bot_pr/target, board_objects).
  try {
    const enriched = (await attachExternalLinks(store, [{ ...task, full_name: fullName, result: parsedResult }], await externalLinkFacts(store, [String(task.id)])))[0];
    const ext = enriched?.external as Record<string, any> | undefined;
    const extPr = ext?.pull_request;
    if (extPr?.url) {
      const synthetic = ghBase !== null && extPr.url === `${ghBase}/pull/${extPr.number}`;
      upsert('pr', String(extPr.url), positiveInt(extPr.number), 'external_links', {
        title: cleanText(extPr.title),
        state: cleanText(extPr.state, 32),
        synthetic,
      });
    }
    const extIssue = ext?.issue;
    if (extIssue?.url) {
      const synthetic = ghBase !== null && extIssue.url === `${ghBase}/issues/${extIssue.number}`;
      upsert('issue', String(extIssue.url), positiveInt(extIssue.number), 'external_links', {
        title: cleanText(extIssue.title),
        state: cleanText(extIssue.state, 32),
        synthetic,
      });
    }
  } catch { /* Non-fatal if a partial test fixture lacks optional board/external tables. */ }

  // 4. bot_pr_states real html_url (for custom GitHub Enterprise / test hosts).
  for (const row of await store.pg.sql`SELECT b.number, s.html_url, s.title, s.state
     FROM bot_pull_requests b
     LEFT JOIN bot_pr_states s ON s.repository_id=b.repository_id AND s.number=b.number
     WHERE b.source_task_id=${String(task.id)} ORDER BY b.number ASC`) {
    const num = positiveInt(row.number);
    if (row.html_url) {
      inspectUrl(row.html_url, 'pr', 'bot_pr_states', { number: num, title: cleanText(row.title), state: cleanText(row.state, 32) });
    } else if (num && ghBase) {
      upsert('pr', `${ghBase}/pull/${num}`, num, 'bot_pull_requests', { title: cleanText(row.title), state: cleanText(row.state, 32), synthetic: true });
    }
  }

  // 5. Additional github_effects rows (e.g. issues / reviews / discussions), in the order they were recorded: the order of
  // the first timeline row each one got.
  for (const row of await store.pg.sql`SELECT e.kind,e.response FROM github_effects e WHERE e.task_id=${String(task.id)} AND e.response IS NOT NULL
    ORDER BY (SELECT min(h.id) FROM task_history h WHERE h.task_id=e.task_id AND h.type='publication' AND h.source_ref='github_effects:'||e.id) NULLS LAST,e.id`) {
    const resp = parseJsonObject(row.response);
    if (!resp) continue;
    const fallbackKind = row.kind === 'pull_request' ? 'pr' : row.kind === 'issue' ? 'issue' : null;
    const meta = { number: positiveInt(resp.number), title: cleanText(resp.title), state: cleanText(resp.state, 32) };
    inspectUrl(resp.html_url, fallbackKind, 'github_effects', meta);
    inspectUrl(resp.pull_request_url, 'pr', 'github_effects', meta);
    inspectUrl(resp.issue_url, 'issue', 'github_effects', meta);
  }

  // 6. Synthesize URLs from bare result pr_number / issue_number when no explicit URL was recorded.
  if (ghBase) {
    for (const num of pendingPrNumbers) {
      if (!prs.has(`pr:${num}`)) {
        upsert('pr', `${ghBase}/pull/${num}`, num, 'result.pr_number', { synthetic: true });
      }
    }
    for (const num of pendingIssueNumbers) {
      if (!issues.has(`issue:${num}`)) {
        upsert('issue', `${ghBase}/issues/${num}`, num, 'result.issue_number', { synthetic: true });
      }
    }
  }

  const stripSynthetic = (list: Iterable<DeliveryLink & { synthetic?: boolean }>): DeliveryLink[] =>
    [...list].map(({ synthetic: _synthetic, ...link }) => link);

  const pull_requests = stripSynthetic(prs.values());
  const issueList = stripSynthetic(issues.values());
  return {
    pull_requests,
    issues: issueList,
    primary_pr: pull_requests[0] ?? null,
    primary_issue: issueList[0] ?? null,
  };
}

export function extractTaskSummaryText(task: Row): string {
  const parsed = parseJsonObject(task.result);
  if (!parsed) return '';
  const report = parseJsonObject(parsed.report);
  const value = parsed.summary ?? report?.summary ?? parsed.pr_url ?? '';
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Formats a concise, structured Chinese task-result card for private-chat notifications
 * and for graceful degradation when a group assistant callback cannot run.
 */
export async function formatTaskResultCardText(
  store: Store,
  task: Row,
  options?: { concise?: boolean },
): Promise<{ text: string; links: TaskDeliveryLinks; title: string; repoName: string; stateLabel: string }> {
  const redactor = configuredRedactor(store);
  const repoName = String(store.directory.project(String(task.repository_id))?.full_name ?? task.repository_id);
  const stateLabel = taskStatusLabel(task.status);
  const title = publicText(formatTaskTitle(task.summary, 120), redactor);
  const links = await extractTaskDeliveryLinks(store, task, repoName);
  const rawSummary = extractTaskSummaryText(task);
  const safeSummary = rawSummary ? publicText(rawSummary, redactor) : '';
  const summary = options?.concise && safeSummary.length > 600
    ? summarizeTaskTitle(safeSummary, 600)
    : safeSummary;

  const lines: string[] = [`${repoName} 的任务「${title}」${stateLabel}`];
  if (summary) lines.push(summary);
  for (const pr of links.pull_requests) {
    if (pr.url !== summary) lines.push(`PR：${pr.url}`);
  }
  for (const issue of links.issues) {
    if (issue.url !== summary) lines.push(`Issue：${issue.url}`);
  }
  if (task.error_code) lines.push(`原因：${task.error_code}`);
  return { text: lines.join('\n'), links, title, repoName, stateLabel };
}

/**
 * Builds the structured JSON payload and English system-callback request passed to a group assistant turn.
 */
export async function buildServiceTaskCallbackRequest(input: ServiceTaskCallbackInput): Promise<{
  request: string;
  payload: Json;
  repoName: string;
  links: TaskDeliveryLinks;
}> {
  const { store, task, origin, previousReports, previousPostedReports, sourceRef } = input;
  const redactor = configuredRedactor(store);
  const repoName = String(store.directory.project(String(task.repository_id))?.full_name ?? task.repository_id);
  const status = String(task.status ?? '');
  const title = publicText(formatTaskTitle(task.summary, 120), redactor);

  let contractGoal = '';
  try {
    const [rec] = await store.pg.sql`SELECT contract FROM task_records WHERE task_id=${String(task.id)}`;
    const parsedContract = parseJsonObject(rec?.contract);
    if (typeof parsedContract?.goal === 'string') {
      contractGoal = publicText(formatTaskTitle(parsedContract.goal, 400), redactor);
    }
  } catch { /* ignore */ }

  const links = await extractTaskDeliveryLinks(store, task, repoName);
  const parsedResult = parseJsonObject(task.result);
  const rawSummary = extractTaskSummaryText(task);
  const safeSummary = rawSummary ? publicText(rawSummary, redactor) : '';
  const boundedSummary = safeSummary.length > 6000
    ? `${safeSummary.slice(0, 6000)}\n[Truncated; call read_project_task if full details are needed.]`
    : safeSummary;

  const deliveryKind = typeof parsedResult?.delivery === 'string'
    ? parsedResult.delivery
    : typeof parseJsonObject(parsedResult?.delivery)?.type === 'string'
      ? String(parseJsonObject(parsedResult?.delivery)!.type)
      : null;

  const unknowns = Array.isArray(parsedResult?.unknowns)
    ? parsedResult!.unknowns
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 10)
        .map(item => publicText(item.trim().slice(0, 300), redactor))
    : [];

  const consoleUrl = origin ? `${origin}/#/tasks/${encodeURIComponent(String(task.id))}` : null;
  const isFirstResult = previousReports === 0;
  const updateRound = previousReports + 1;
  const scriptSelfHeal = await readTaskScriptSelfHealNotification(store, String(task.id), origin).catch(() => null);

  const payload: Json = {
    event_type: 'project_task_result',
    repository: repoName,
    task_id: String(task.id),
    console_url: consoleUrl,
    title,
    ...(contractGoal && contractGoal !== title ? { goal: contractGoal } : {}),
    status,
    error_code: task.error_code ? String(task.error_code) : null,
    is_first_result: isFirstResult,
    update_round: updateRound,
    previous_reports_count: previousReports,
    previous_posted_count: previousPostedReports,
    delivery: {
      ...(deliveryKind ? { kind: deliveryKind } : {}),
      pull_requests: links.pull_requests.map(({ number, url, title: prTitle, state }) => ({
        number,
        url,
        ...(prTitle ? { title: publicText(prTitle, redactor) } : {}),
        ...(state ? { state } : {}),
      })),
      issues: links.issues.map(({ number, url, title: issueTitle, state }) => ({
        number,
        url,
        ...(issueTitle ? { title: publicText(issueTitle, redactor) } : {}),
        ...(state ? { state } : {}),
      })),
    },
    ...(scriptSelfHeal ? { script_self_heal: scriptSelfHeal as unknown as Json } : {}),
    result_summary: boundedSummary,
    ...(unknowns.length ? { unknowns } : {}),
    source_message_ref: sourceRef as Json | null,
  };

  const request = [
    'System callback: a project task delegated from this group has an update or reached a terminal state.',
    'Review the structured task_result payload below together with this group\'s conversation context, and post a concise, natural Simplified Chinese report (with clickable Markdown links for any delivered PR, Issue, and console_url), or call stay_silent if this is a minor follow-up round update that does not need to interrupt the group.',
    'Do not dump raw internal English acceptance logs verbatim.',
    JSON.stringify(payload, null, 2),
  ].join('\n\n');

  return { request, payload, repoName, links };
}

const NON_RETRYABLE_ASSISTANT_CODES = new Set([
  'channel_service_model_not_configured',
  'channel_service_model_unavailable',
  'model_not_available',
  'model_not_configured',
  'model_authentication_failed',
  'model_request_invalid',
  'model_response_too_large',
  'agent_limits_invalid',
  'agent_tools_invalid',
  'harness_environment_required',
  'harness_role_unsupported',
  'stage_budget_exhausted',
  'role_budget_exhausted',
  'model_budget_exceeded',
  'budget_exceeded',
]);

/**
 * Permanent model / budget / configuration failures where retrying the assistant turn will not
 * recover; degrade immediately to the structured fallback card (once authority is re-verified).
 */
export function isNonRetryableAssistantError(error: unknown): boolean {
  if (error instanceof TaskError && error.state === 'waiting_configuration') return true;
  const code = error instanceof HttpError || error instanceof TaskError ? error.code : '';
  if (NON_RETRYABLE_ASSISTANT_CODES.has(code)) return true;
  if (/budget/i.test(code)) return true;
  const httpMatch = /^model_http_(\d{3})$/.exec(code);
  if (httpMatch) {
    const status = Number(httpMatch[1]);
    return status >= 400 && status < 500 && ![408, 425, 429].includes(status);
  }
  if (error instanceof HttpError && error.status >= 400 && error.status < 500 && ![408, 409, 425, 429].includes(error.status)) {
    return true;
  }
  return false;
}
