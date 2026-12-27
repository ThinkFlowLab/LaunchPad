import { configuredRedactor } from '../core/redaction.js';
import { digest, fail, randomId, type Json } from '../core/security.js';
import type { Row, Store } from '../storage/database.js';
import { safeShutdown } from '../maintenance/safe-shutdown.js';
import { Redactor, TaskError } from '../agent/common.js';
import { openModel, type RuntimeModel } from '../agent/model.js';
import { requestModel } from '../agent/gateway.js';
import { groupAssistant, modelGaps } from '../service-roles/roles.js';
import { DEFAULT_MAX_OUTPUT_TOKENS, modelCapabilities, modelCatalog, modelProtocol } from '../models/catalog.js';
import { isContextOverflowMessage } from '../models/output-limit.js';
import { consolidationSettings, evaluateConsolidationWindow } from '../memory/consolidation-storage.js';
import { localParts } from '../schedules/time.js';
import { traceClean } from '../tasks/trace.js';
import { bindingScope, ChannelServiceBindings, scopeProjects } from './service-bindings.js';
import { ChannelLedger } from './ledger.js';
import type { ChannelMembers } from './members.js';
import { channelGet, channelRun, channelTransaction } from './repo.js';
import { channelAll } from './repo.js';

export const DEFAULT_TOPIC_SUMMARY_IDLE_MS = 30 * 60_000;
export const DEFAULT_TOPIC_SUMMARY_CONCURRENCY = 2;
const DEFAULT_BATCH_MESSAGES = 150;
const DEFAULT_BATCH_BYTES = 120 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;
export const MAX_TOPIC_OUTPUT_TOKENS = 16_384;
export const MAX_TOPIC_RETRY_OUTPUT_TOKENS = DEFAULT_MAX_OUTPUT_TOKENS;
const MIN_CONTEXT_OUTPUT_TOKENS = 1024;
const CONTEXT_SAFETY_MARGIN_TOKENS = 512;
const MAX_TRUNCATION_SPLIT_DEPTH = 2;
const DEFAULT_QUERY_LIMIT = 15;
const MAX_QUERY_LIMIT = 50;
const MAX_INDEX_TOPICS = 20;
const MAX_INDEX_BYTES = 16 * 1024;
const MAX_MESSAGE_CHARS_FOR_SUMMARY = 4000;
const MAX_TOPICS_PER_WINDOW = 12;
export const TOPIC_SUMMARY_BASE_BACKOFF_MS = 60_000;
export const TOPIC_SUMMARY_MAX_BACKOFF_MS = 6 * 60 * 60_000;
const MAX_BACKOFF_SHIFT = 10;

const TOPIC_SUMMARY_SYSTEM_PROMPT = [
  'You are a background conversation archivist organizing a Feishu group chat window into structured topic summaries.',
  'Read the chronological messages carefully. Messages from different discussions may be interleaved in the same window.',
  'Group substantive discussions into 0 to 12 coherent topics. Return {"topics": []} if the window only contains trivial greetings, acknowledgments, stickers, or noise with no durable information.',
  'Each topic must cite only real message_id values present in the input messages.',
  'Never invent facts, decisions, timestamps, or message IDs. Write topic titles, summaries, key_points, decisions, and open_questions in the primary language used by the group participants.',
  'Output STRICT JSON only (no markdown fences, no commentary outside JSON) with schema:',
  '{"topics":[{"title":"concise topic title","summary":"2-4 sentence factual summary","key_points":["..."],"decisions":["..."],"open_questions":["..."],"message_ids":["om_..."]}]}',
].join('\n');

export interface TopicSummaryParticipant {
  id: string;
  tenant?: string;
  name?: string;
}

export interface StoredTopicSummaryPayload {
  title: string;
  summary: string;
  key_points: string[];
  decisions: string[];
  open_questions: string[];
  participants: TopicSummaryParticipant[];
  message_ids: string[];
}

export interface TopicSummaryQuery {
  from?: number | string;
  to?: number | string;
  participant?: string;
  keyword?: string;
  cursor?: string;
  limit?: number;
}

export interface TopicSummaryQueryOptions {
  fence?: string;
  timezone?: string;
  namer?: (person: { id: string; tenant: string }) => string | undefined;
}

export interface TopicCatchUpResult {
  processed_windows: number;
  topics_written: number;
  skipped?: string;
  yielded?: boolean;
  error?: string;
}

export interface ChannelTopicSummarizerOptions {
  idleMs?: number;
  maxConcurrency?: number;
  clock?: () => number;
  batchMessages?: number;
  batchBytes?: number;
  requestTimeoutMs?: number;
  isChatBusy?: (chatId: string) => boolean;
}

const wallMs = (p: number[]) => Date.UTC(p[0]!, p[1]! - 1, p[2]!, p[3]!, p[4]!);

function localMidnightMs(year: number, month: number, day: number, timezone: string): number {
  const probe = Date.UTC(year, month - 1, day, 0, 0, 0);
  const offsets = new Set<number>();
  for (const deltaHours of [-36, -12, 0, 12, 36]) {
    const at = probe + deltaHours * 3600_000;
    offsets.add(wallMs(localParts(at, timezone)) - at);
  }
  const target = Date.UTC(year, month - 1, day, 0, 0);
  const exact = [...offsets].map(offset => target - offset).filter(at => wallMs(localParts(at, timezone)) === target);
  if (exact.length) return Math.min(...exact);
  const approx = target - (wallMs(localParts(probe, timezone)) - probe);
  for (let at = approx - 3 * 3600_000; at <= approx + 3 * 3600_000; at += 60_000) {
    const p = localParts(at, timezone);
    if (p[0] === year && p[1] === month && p[2] === day) return at;
  }
  return approx;
}

export function formatTopicDate(timestampMs: number, timezone: string): string {
  const [y, m, d] = localParts(timestampMs, timezone);
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Parses an optional epoch-ms integer, `YYYY-MM-DD` local date, or ISO-8601 timestamp for topic summary queries. */
export function parseSummaryTimeBound(value: unknown, bound: 'from' | 'to', timezone: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return fail(400, 'invalid_pagination');
    return value;
  }
  if (typeof value !== 'string') return fail(400, 'invalid_pagination');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return fail(400, 'invalid_pagination');
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateMatch) {
    const year = Number(dateMatch[1]), month = Number(dateMatch[2]), day = Number(dateMatch[3]);
    const check = new Date(Date.UTC(year, month - 1, day));
    if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
      fail(400, 'invalid_pagination');
    }
    if (bound === 'from') return localMidnightMs(year, month, day, timezone);
    const nextDay = new Date(Date.UTC(year, month - 1, day + 1));
    return localMidnightMs(nextDay.getUTCFullYear(), nextDay.getUTCMonth() + 1, nextDay.getUTCDate(), timezone) - 1;
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) fail(400, 'invalid_pagination');
    return Math.floor(parsed);
  }
  fail(400, 'invalid_pagination');
}

function enrichParticipants(
  participants: TopicSummaryParticipant[],
  namer?: (person: { id: string; tenant: string }) => string | undefined,
): TopicSummaryParticipant[] {
  if (!namer) return participants;
  return participants.map(p => {
    if (!p.id) return p;
    const known = p.tenant ? namer({ id: p.id, tenant: p.tenant }) : undefined;
    return known ? { ...p, name: known } : p;
  });
}

/** Structured, multi-filter, cursor-paginated query over local topic summaries (#1508). */
export async function queryTopicSummaries(
  store: Store,
  chatId: string,
  input: TopicSummaryQuery = {},
  options: TopicSummaryQueryOptions = {},
): Promise<Json> {
  const timezone = options.timezone ?? consolidationSettings(store).timezone;
  const limit = input.limit ?? DEFAULT_QUERY_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_QUERY_LIMIT) fail(400, 'invalid_pagination');
  if (input.participant !== undefined && (typeof input.participant !== 'string' || input.participant.length > 200)) fail(400, 'invalid_pagination');
  if (input.keyword !== undefined && (typeof input.keyword !== 'string' || input.keyword.length > 200)) fail(400, 'invalid_pagination');
  if (input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length > 512)) fail(400, 'invalid_pagination');

  const fromMs = parseSummaryTimeBound(input.from, 'from', timezone);
  const toMs = parseSummaryTimeBound(input.to, 'to', timezone);
  if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) fail(400, 'invalid_pagination');
  const participantNeedle = input.participant?.trim().toLocaleLowerCase() || '';
  const keywordNeedle = input.keyword?.trim().toLocaleLowerCase() || '';

  const cursorScope = digest(JSON.stringify({
    chatId, from: fromMs ?? null, to: toMs ?? null, participant: participantNeedle, keyword: keywordNeedle, fence: options.fence ?? null,
  }));
  let scanEnd = Number.MAX_SAFE_INTEGER;
  let scanStart = Number.MAX_SAFE_INTEGER;
  let scanId = '\uffff';
  let hasCursor = false;
  if (input.cursor) {
    try {
      const parsed = JSON.parse(Buffer.from(input.cursor, 'base64url').toString());
      if (!Number.isSafeInteger(parsed.end_time) || parsed.end_time < 0
        || !Number.isSafeInteger(parsed.start_time) || parsed.start_time < 0
        || typeof parsed.id !== 'string' || parsed.scope !== cursorScope) {
        throw new Error('invalid');
      }
      scanEnd = parsed.end_time;
      scanStart = parsed.start_time;
      scanId = parsed.id;
      hasCursor = true;
    } catch {
      fail(400, 'invalid_pagination');
    }
  }

  const stateRow = await channelGet(store, 'SELECT * FROM channel_topic_summary_state WHERE chat_id=?', chatId);
  const validState = stateRow && (options.fence === undefined || String(stateRow.authorization_fence) === options.fence)
    ? stateRow
    : undefined;
  const fenceClause = options.fence !== undefined ? ' AND authorization_fence=?' : '';
  const fenceArgs = options.fence !== undefined ? [options.fence] : [];
  // Both counts in one query.
  const counts = await channelGet(store, `SELECT count(*) AS n,count(*) FILTER (WHERE needs_refresh=1) AS dirty FROM channel_topic_summaries WHERE chat_id=?${fenceClause}`, chatId, ...fenceArgs);
  const totalTopics = Number(counts?.n ?? 0), dirtyTopics = Number(counts?.dirty ?? 0);

  const items: Json[] = [];
  let skippedCorrupt = 0;
  let exhausted = false;
  {
    const conditions = ['chat_id=?'];
    const args: (string | number)[] = [chatId];
    if (options.fence !== undefined) { conditions.push('authorization_fence=?'); args.push(options.fence); }
    if (fromMs !== undefined) { conditions.push('end_time>=?'); args.push(fromMs); }
    if (toMs !== undefined) { conditions.push('start_time<=?'); args.push(toMs); }
    const redactor = configuredRedactor(store);
    while (items.length <= limit) {
      const cursorSql = hasCursor
        ? ' AND (end_time<? OR (end_time=? AND (start_time<? OR (start_time=? AND id<?))))'
        : '';
      const cursorArgs = hasCursor ? [scanEnd, scanEnd, scanStart, scanStart, scanId] : [];
      const batch = (await channelAll(store,
        `SELECT * FROM channel_topic_summaries
         WHERE ${conditions.join(' AND ')}${cursorSql}
         ORDER BY end_time DESC, start_time DESC, id DESC LIMIT 100`,
        ...args, ...cursorArgs,
      ));
      if (!batch.length) { exhausted = true; break; }
      for (const row of batch) {
        scanEnd = Number(row.end_time);
        scanStart = Number(row.start_time);
        scanId = String(row.id);
        hasCursor = true;
        const recalledPending = Number(row.needs_refresh) === 1 && row.refresh_reason === 'recalled';
        if (recalledPending) {
          // Never leak recalled text or allow keyword/participant search oracle on recalled-dirty shards.
          if (participantNeedle || keywordNeedle) continue;
          items.push({
            id: String(row.id),
            topic_date: String(row.topic_date),
            start_time: Number(row.start_time),
            end_time: Number(row.end_time),
            first_message_id: String(row.first_message_id),
            last_message_id: String(row.last_message_id),
            message_count: Number(row.message_count),
            needs_refresh: true,
            refresh_reason: 'recalled',
            withheld: true,
            notice: 'A message in this time range was recalled; this topic summary is withheld pending background refresh. Use search_conversation_history to inspect current messages.',
          });
          if (items.length > limit) break;
          continue;
        }
        let opened: StoredTopicSummaryPayload;
        try {
          opened = store.secrets.open(row.payload, 'channel-topic-summary:' + chatId + ':' + row.id) as unknown as StoredTopicSummaryPayload;
        } catch {
          skippedCorrupt++;
          continue;
        }
        const participants = enrichParticipants(Array.isArray(opened.participants) ? opened.participants : [], options.namer);
        if (participantNeedle) {
          const matched = participants.some(p =>
            String(p.id ?? '').toLocaleLowerCase().includes(participantNeedle)
            || String(p.name ?? '').toLocaleLowerCase().includes(participantNeedle),
          );
          if (!matched) continue;
        }
        if (keywordNeedle) {
          const haystack = [
            opened.title,
            opened.summary,
            ...(Array.isArray(opened.key_points) ? opened.key_points : []),
            ...(Array.isArray(opened.decisions) ? opened.decisions : []),
            ...(Array.isArray(opened.open_questions) ? opened.open_questions : []),
          ].join('\n').toLocaleLowerCase();
          if (!haystack.includes(keywordNeedle)) continue;
        }
        const cleaned = redactor.clean(traceClean({
          title: String(opened.title ?? ''),
          summary: String(opened.summary ?? ''),
          key_points: Array.isArray(opened.key_points) ? opened.key_points : [],
          decisions: Array.isArray(opened.decisions) ? opened.decisions : [],
          open_questions: Array.isArray(opened.open_questions) ? opened.open_questions : [],
          participants: participants.map(p => ({ id: p.id, ...(p.name ? { name: p.name } : {}) })),
        })) as Json;
        items.push({
          id: String(row.id),
          topic_date: String(row.topic_date),
          start_time: Number(row.start_time),
          end_time: Number(row.end_time),
          first_message_id: String(row.first_message_id),
          last_message_id: String(row.last_message_id),
          message_count: Number(row.message_count),
          ...cleaned,
          needs_refresh: Boolean(row.needs_refresh),
          ...(row.needs_refresh && row.refresh_reason ? { refresh_reason: String(row.refresh_reason) } : {}),
        });
        if (items.length > limit) break;
      }
      if (items.length > limit) break;
      if (batch.length < 100) { exhausted = true; break; }
    }
  }

  const hasMore = !exhausted && items.length > limit;
  const page = items.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = hasMore && last
    ? Buffer.from(JSON.stringify({
      end_time: Number(last.end_time),
      start_time: Number(last.start_time),
      id: String(last.id),
      scope: cursorScope,
    })).toString('base64url')
    : null;

  return {
    chat_id: chatId,
    state: totalTopics > 0 ? 'available' : validState?.covered_time ? 'no_substantive_topics' : 'not_summarized',
    topics: page,
    next_cursor: nextCursor,
    has_more: hasMore,
    coverage: {
      total_topics: totalTopics,
      dirty_topics: dirtyTopics,
      ...(skippedCorrupt > 0 ? { skipped_corrupt: skippedCorrupt } : {}),
      covered_through_time: validState ? Number(validState.covered_time) : 0,
      covered_through_message_id: validState ? String(validState.covered_message_id) : '',
      last_run_at: validState ? Number(validState.last_run_at) : 0,
      last_trigger: validState?.last_trigger ? String(validState.last_trigger) : null,
      last_status: validState?.last_status ? String(validState.last_status) : null,
      timezone,
    },
    authority: 'Derived topic summaries for navigation only; not proof of facts or user decisions. Verify details with search_conversation_history or read_conversation_message.',
  };
}

/** Lightweight recent topic summary index injected only on Pi cold start (bounded <= 16 KiB, skips recalled-dirty shards). */
export async function recentTopicSummaryIndex(
  store: Store,
  chatId: string,
  fence: string,
  options: { namer?: (person: { id: string; tenant: string }) => string | undefined; limit?: number } = {},
): Promise<Json[]> {
  const limit = Math.min(options.limit ?? MAX_INDEX_TOPICS, MAX_INDEX_TOPICS);
  const rows = (await channelAll(store,
    `SELECT * FROM channel_topic_summaries
     WHERE chat_id=? AND authorization_fence=? AND NOT (needs_refresh=1 AND refresh_reason='recalled')
     ORDER BY end_time DESC, start_time DESC, id DESC LIMIT ?`,
    chatId, fence, limit,
  ));
  const redactor = configuredRedactor(store);
  const entries: Json[] = [];
  let bytes = 2;
  for (const row of rows) {
    let opened: StoredTopicSummaryPayload;
    try {
      opened = store.secrets.open(row.payload, 'channel-topic-summary:' + chatId + ':' + row.id) as unknown as StoredTopicSummaryPayload;
    } catch {
      continue;
    }
    const participants = enrichParticipants(Array.isArray(opened.participants) ? opened.participants : [], options.namer)
      .slice(0, 8)
      .map(p => p.name || p.id)
      .filter(Boolean);
    const previewRaw = String(opened.summary ?? '').replace(/\s+/g, ' ').trim();
    const entry = redactor.clean(traceClean({
      id: String(row.id),
      topic_date: String(row.topic_date),
      start_time: Number(row.start_time),
      end_time: Number(row.end_time),
      first_message_id: String(row.first_message_id),
      last_message_id: String(row.last_message_id),
      title: String(opened.title ?? '').slice(0, 120),
      summary_preview: previewRaw.length > 200 ? previewRaw.slice(0, 197) + '...' : previewRaw,
      participants,
      ...(row.needs_refresh ? { needs_refresh: true } : {}),
    })) as Json;
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (entries.length > 0 && bytes + size > MAX_INDEX_BYTES) break;
    entries.push(entry);
    bytes += size;
  }
  return entries;
}

function clampList(value: unknown, maxItems = 8, maxLen = 300): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const cleaned = item.replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    out.push(cleaned.slice(0, maxLen));
    if (out.length >= maxItems) break;
  }
  return out;
}

function parseTopicJson(rawText: string): { topics: Record<string, unknown>[] } {
  const trimmed = rawText.trim();
  if (!trimmed) throw new Error('topic_summary_empty_response');
  let candidate = trimmed;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced) candidate = fenced[1]!.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start === -1 || end <= start) throw new Error('topic_summary_invalid_json');
    try {
      parsed = JSON.parse(candidate.slice(start, end + 1));
    } catch {
      throw new Error('topic_summary_invalid_json');
    }
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as any).topics)) {
    throw new Error('topic_summary_invalid_schema');
  }
  return { topics: (parsed as any).topics.filter((item: unknown) => item && typeof item === 'object') };
}

function isOutputTruncated(value: any, maxOutputTokens: number): boolean {
  const finishReason = String(value?.choices?.[0]?.finish_reason ?? '').trim().toLowerCase();
  if (finishReason === 'length' || finishReason === 'max_tokens') return true;
  const usage = value?.usage;
  const outputTokens = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0);
  return Number.isFinite(outputTokens) && maxOutputTokens > 0 && outputTokens >= maxOutputTokens;
}

function estimatePromptTokens(userPayload: string): number {
  const bytes = Buffer.byteLength(TOPIC_SUMMARY_SYSTEM_PROMPT) + Buffer.byteLength(userPayload);
  return Math.ceil(bytes / 3) + CONTEXT_SAFETY_MARGIN_TOKENS;
}

function fitOutputBudget(desiredBudget: number, contextWindow: number, userPayload: string): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return desiredBudget;
  const remaining = contextWindow - estimatePromptTokens(userPayload);
  if (remaining >= desiredBudget) return desiredBudget;
  const floor = Math.min(desiredBudget, MIN_CONTEXT_OUTPUT_TOKENS);
  return Math.max(floor, Math.min(desiredBudget, remaining));
}

interface AnchoredTopic {
  topic_date: string;
  start_time: number;
  end_time: number;
  first_message_id: string;
  last_message_id: string;
  message_count: number;
  payload: StoredTopicSummaryPayload;
}

function anchorTopics(
  rawTopics: Record<string, unknown>[],
  windowMessages: Json[],
  timezone: string,
  redactor: ReturnType<typeof configuredRedactor>,
  namer?: (person: { id: string; tenant: string }) => string | undefined,
): AnchoredTopic[] {
  if (!windowMessages.length) return [];
  const indexById = new Map<string, number>();
  windowMessages.forEach((m, idx) => indexById.set(String(m.message_id), idx));
  const anchored: AnchoredTopic[] = [];

  for (const raw of rawTopics.slice(0, MAX_TOPICS_PER_WINDOW)) {
    const title = redactor.text(String(raw.title ?? '').replace(/\s+/g, ' ').trim()).slice(0, 160);
    const summary = redactor.text(String(raw.summary ?? '').trim()).slice(0, 1500);
    if (!title && !summary) continue;

    let matchedIndices: number[] = [];
    if (Array.isArray(raw.message_ids)) {
      const seen = new Set<number>();
      for (const id of raw.message_ids) {
        const idx = typeof id === 'string' ? indexById.get(id) : undefined;
        if (idx !== undefined && !seen.has(idx)) { seen.add(idx); matchedIndices.push(idx); }
      }
      matchedIndices.sort((a, b) => a - b);
    }
    if (!matchedIndices.length && typeof raw.first_message_id === 'string' && typeof raw.last_message_id === 'string') {
      const a = indexById.get(raw.first_message_id), b = indexById.get(raw.last_message_id);
      if (a !== undefined && b !== undefined) {
        const lo = Math.min(a, b), hi = Math.max(a, b);
        for (let i = lo; i <= hi; i++) matchedIndices.push(i);
      }
    }
    if (!matchedIndices.length) {
      matchedIndices = windowMessages.map((_, idx) => idx);
    }

    const matched = matchedIndices.map(i => windowMessages[i]!);
    const first = matched[0]!, last = matched.at(-1)!;
    const startTime = Number(first.created_at), endTime = Number(last.created_at);
    const participantMap = new Map<string, TopicSummaryParticipant>();
    for (const m of matched) {
      if (m.sender_type === 'bot') continue;
      const sid = String(m.sender_id ?? '');
      if (!sid) continue;
      const tenant = String(m.sender_tenant ?? '');
      const key = `${tenant}:${sid}`;
      if (!participantMap.has(key)) {
        const name = tenant && namer ? namer({ id: sid, tenant }) : undefined;
        participantMap.set(key, { id: sid, ...(tenant ? { tenant } : {}), ...(name ? { name } : {}) });
      }
    }
    if (!participantMap.size) {
      for (const m of matched) {
        const sid = String(m.sender_id ?? '');
        if (!sid) continue;
        const tenant = String(m.sender_tenant ?? '');
        const key = `${tenant}:${sid}`;
        if (!participantMap.has(key)) participantMap.set(key, { id: sid, ...(tenant ? { tenant } : {}) });
      }
    }

    const cleanStrings = (items: string[]) => items.map(s => redactor.text(s));
    anchored.push({
      topic_date: formatTopicDate(startTime, timezone),
      start_time: startTime,
      end_time: endTime,
      first_message_id: String(first.message_id),
      last_message_id: String(last.message_id),
      message_count: matched.length,
      payload: {
        title: title || summary.slice(0, 80),
        summary: summary || title,
        key_points: cleanStrings(clampList(raw.key_points)),
        decisions: cleanStrings(clampList(raw.decisions)),
        open_questions: cleanStrings(clampList(raw.open_questions)),
        participants: [...participantMap.values()],
        message_ids: matched.map(m => String(m.message_id)),
      },
    });
  }
  return anchored;
}

function formatMessageForSummary(
  msg: Json,
  timezone: string,
  namer?: (person: { id: string; tenant: string }) => string | undefined,
): Json {
  const senderId = String(msg.sender_id ?? '');
  const senderTenant = String(msg.sender_tenant ?? '');
  const senderName = msg.sender_type === 'user' && senderId && senderTenant && namer
    ? namer({ id: senderId, tenant: senderTenant })
    : undefined;
  const content = String(msg.content ?? '');
  const [y, m, d, hh, mm] = localParts(Number(msg.created_at), timezone);
  const localTime = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')} ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  return {
    message_id: String(msg.message_id),
    time: localTime,
    created_at: Number(msg.created_at),
    sender_type: String(msg.sender_type ?? 'user'),
    sender_id: senderId,
    ...(senderName ? { sender_name: senderName } : {}),
    ...(msg.parent_id ? { parent_id: String(msg.parent_id) } : {}),
    ...(msg.thread_id ? { thread_id: String(msg.thread_id) } : {}),
    content: content.length > MAX_MESSAGE_CHARS_FOR_SUMMARY ? content.slice(0, MAX_MESSAGE_CHARS_FOR_SUMMARY) + '…[truncated]' : content,
  };
}

function sliceWindowByBytes(messages: Json[], maxBytes: number, timezone: string, namer?: (person: { id: string; tenant: string }) => string | undefined): {
  raw: Json[];
  formatted: Json[];
} {
  const raw: Json[] = [];
  const formatted: Json[] = [];
  let bytes = 2;
  for (const msg of messages) {
    const item = formatMessageForSummary(msg, timezone, namer);
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (raw.length > 0 && bytes + size > maxBytes) break;
    raw.push(msg);
    formatted.push(item);
    bytes += size;
  }
  return { raw, formatted };
}

/**
 * Asynchronous background topic summarizer for bound Feishu groups (#1508).
 * Triggers strictly after 30 minutes of chat idle (no message-count fallback),
 * or during the nightly fallback window / upstream of nightly ~/memory/ consolidation.
 */
export class ChannelTopicSummarizer {
  private readonly active = new Map<string, { controller: AbortController; promise: Promise<TopicCatchUpResult>; trigger: 'idle' | 'nightly' }>();
  private readonly failedModelSignatures = new Map<string, string>();
  private stopped = false;
  private ticking = false;
  private readonly idleMs: number;
  private readonly maxConcurrency: number;
  private readonly clock: () => number;
  private readonly batchMessages: number;
  private readonly batchBytes: number;
  private readonly requestTimeoutMs: number;

  constructor(
    readonly store: Store,
    readonly ledger: ChannelLedger,
    readonly bindings: ChannelServiceBindings,
    readonly members?: ChannelMembers,
    private readonly options: ChannelTopicSummarizerOptions = {},
  ) {
    this.idleMs = options.idleMs ?? DEFAULT_TOPIC_SUMMARY_IDLE_MS;
    this.maxConcurrency = options.maxConcurrency ?? DEFAULT_TOPIC_SUMMARY_CONCURRENCY;
    this.clock = options.clock ?? (() => Date.now());
    this.batchMessages = options.batchMessages ?? DEFAULT_BATCH_MESSAGES;
    this.batchBytes = options.batchBytes ?? DEFAULT_BATCH_BYTES;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  close(): void {
    this.stopped = true;
    this.failedModelSignatures.clear();
    for (const entry of this.active.values()) entry.controller.abort();
  }

  private modelSignature(modelId: unknown): string {
    if (!modelId) return '';
    const row = modelCatalog(this.store).model(String(modelId));
    if (!row?.api_key) return '';
    const caps = modelCapabilities(this.store, row as any);
    const proto = modelProtocol(this.store, row as any);
    return JSON.stringify([
      row.id,
      row.version,
      row.api_url,
      row.model_name,
      row.updated_at ?? null,
      caps.context_window,
      caps.max_output_tokens,
      caps.reasoning,
      proto.interface_type,
      proto.auth_header,
    ]);
  }

  cancelChat(chatId: string): void {
    const entry = this.active.get(chatId);
    if (entry) entry.controller.abort();
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.active.values()].map(entry => entry.promise));
  }

  activeCount(): number {
    return this.active.size;
  }

  private async isChatRunning(chatId: string): Promise<boolean> {
    if (this.options.isChatBusy?.(chatId)) return true;
    return !!(await channelGet(this.store, "SELECT 1 FROM channel_service_turns WHERE chat_id=? AND state='running' LIMIT 1", chatId));
  }

  /** `state` is the chat's summary state row as read by the tick (any fence); only a row under `fence` counts. */
  private async inspectPendingWork(chatId: string, binding: Row, fence: string, state: Row | undefined): Promise<{
    hasWork: boolean;
    validState: Row | undefined;
  }> {
    const validState = state && String(state.authorization_fence) === fence ? state : undefined;
    if (validState && validState.dirty_from !== null && validState.dirty_to !== null) return { hasWork: true, validState };
    const hasDirtyShard = !!(await channelGet(this.store,
      'SELECT 1 FROM channel_topic_summaries WHERE chat_id=? AND authorization_fence=? AND needs_refresh=1 LIMIT 1',
      chatId, fence,
    ));
    if (hasDirtyShard) return { hasWork: true, validState };
    const projects = scopeProjects(this.store, String(binding.principal_id));
    if (!projects.length) return { hasWork: false, validState };
    const scopes = [bindingScope(String(binding.id)), ...projects];
    const coveredTime = validState ? Number(validState.covered_time) : 0;
    const coveredId = validState ? String(validState.covered_message_id) : '';
    // Existence only: the plain message rows, without their resource views.
    const nextMsg = await this.ledger.liveAfter(chatId, { created_at: coveredTime, message_id: coveredId }, scopes, fence, 1);
    return { hasWork: nextMsg.length > 0, validState };
  }

  /** Periodic scan: launches bounded background topic summaries for idle (>= 30m) or nightly-due bound groups. */
  async tick(now = this.clock()): Promise<{ launched: number; skipped: number }> {
    if (this.stopped || this.ticking || safeShutdown.pausing) return { launched: 0, skipped: 0 };
    this.ticking = true;
    let launched = 0, skipped = 0;
    try {
      const settings = consolidationSettings(this.store);
      const { inWindow: inNightlyWindow, logicalDay } = evaluateConsolidationWindow(now, settings);
      // One query for every bound group: its binding row plus what decides a skip without the binding's fence (a running
      // turn, the last message time) and its summary state row (JSON, read against the fence below).
      const groups = (await channelAll(this.store,
        `SELECT b.*,
                EXISTS(SELECT 1 FROM channel_service_turns t WHERE t.chat_id=h.id AND t.state='running') AS topic_turn_running,
                (SELECT coalesce(max(m.created_at),0) FROM channel_messages m WHERE m.chat_id=h.id) AS topic_last_message_at,
                (SELECT row_to_json(s) FROM channel_topic_summary_state s WHERE s.chat_id=h.id) AS topic_state
         FROM channel_service_bindings b
         JOIN channel_chats h ON h.id=b.chat_id
         JOIN channel_connectors c ON c.id=h.connector_id
         WHERE b.enabled=1 AND h.chat_type='group' AND h.state='active'
           AND c.enabled=1 AND c.app_id=h.app_id AND c.installation_tenant=h.installation_tenant
         ORDER BY h.id`,
      ));
      for (const binding of groups) {
        if (this.stopped || safeShutdown.pausing || this.active.size >= this.maxConcurrency) break;
        const chatId = String(binding.chat_id);
        if (this.active.has(chatId) || this.options.isChatBusy?.(chatId) || binding.topic_turn_running) { skipped++; continue; }
        const lastMessageAt = Number(binding.topic_last_message_at ?? 0);
        const isIdle = lastMessageAt === 0 || (now - lastMessageAt >= this.idleMs);
        // Neither idle nor in the nightly window: skipped whatever the state says, before the binding checks read anything.
        if (!isIdle && !inNightlyWindow) { skipped++; continue; }
        try { await this.bindings.assertUsable(binding); } catch { skipped++; continue; }
        const fence = await this.bindings.fence(chatId);
        const state = binding.topic_state == null ? undefined : JSON.parse(String(binding.topic_state)) as Row;
        const { hasWork, validState } = await this.inspectPendingWork(chatId, binding, fence, state);
        if (!hasWork) {
          if (!validState || Number(validState.attempts ?? 0) === 0) this.failedModelSignatures.delete(chatId);
          skipped++; continue;
        }
        const currentSig = this.modelSignature(binding.model_id);
        const failedSig = this.failedModelSignatures.get(chatId);
        const modelConfigChanged = failedSig !== undefined && currentSig !== '' && failedSig !== currentSig;
        if (validState && Number(validState.next_attempt ?? 0) > now) {
          if (!modelConfigChanged) {
            if (failedSig === undefined && currentSig !== '') this.failedModelSignatures.set(chatId, currentSig);
            skipped++; continue;
          }
        } else if (!validState || Number(validState.attempts ?? 0) === 0) {
          this.failedModelSignatures.delete(chatId);
        }

        const isNightlyDue = inNightlyWindow && (!validState || String(validState.last_nightly_day ?? '') !== logicalDay);
        // No message-count fallback: only summarize when idle >= 30m or during nightly fallback window.
        if (!isIdle && !isNightlyDue) { skipped++; continue; }

        const trigger: 'idle' | 'nightly' = isIdle ? 'idle' : 'nightly';
        void this.launch(chatId, trigger, {
          now,
          logicalDay: isNightlyDue ? logicalDay : undefined,
          resetBackoff: modelConfigChanged,
          rethrowControlStop: false,
        }).catch(() => {});
        launched++;
      }
    } finally {
      this.ticking = false;
    }
    return { launched, skipped };
  }

  /**
   * Upstream catch-up invoked by nightly group ~/memory/ consolidation so the consolidation agent can read up-to-date
   * topic summaries. Deduplicates with any in-flight background worker for the same chat.
   */
  async catchUpForNightly(
    chatId: string,
    options: { signal?: AbortSignal; guard?: () => Promise<void> | void; logicalDay?: string } = {},
  ): Promise<TopicCatchUpResult> {
    if (this.stopped) return { processed_windows: 0, topics_written: 0, skipped: 'stopped' };
    const existing = this.active.get(chatId);
    if (existing) {
      await existing.promise.catch(() => {});
      if (this.stopped || options.signal?.aborted) return { processed_windows: 0, topics_written: 0, skipped: 'cancelled' };
    }
    const now = this.clock();
    const logicalDay = options.logicalDay ?? evaluateConsolidationWindow(now, consolidationSettings(this.store)).logicalDay;
    return await this.launch(chatId, 'nightly', {
      now,
      logicalDay,
      externalSignal: options.signal,
      externalGuard: options.guard,
      ignoreBackoff: true,
      rethrowControlStop: true,
    });
  }

  private launch(
    chatId: string,
    trigger: 'idle' | 'nightly',
    opts: {
      now: number;
      logicalDay?: string;
      externalSignal?: AbortSignal;
      externalGuard?: () => Promise<void> | void;
      ignoreBackoff?: boolean;
      resetBackoff?: boolean;
      rethrowControlStop?: boolean;
    },
  ): Promise<TopicCatchUpResult> {
    const controller = new AbortController();
    const promise = this.processChat(chatId, trigger, controller, opts)
      .finally(() => {
        const cur = this.active.get(chatId);
        if (cur?.promise === promise) this.active.delete(chatId);
      });
    this.active.set(chatId, { controller, promise, trigger });
    return promise;
  }

  private async processChat(
    chatId: string,
    trigger: 'idle' | 'nightly',
    controller: AbortController,
    opts: {
      now: number;
      logicalDay?: string;
      externalSignal?: AbortSignal;
      externalGuard?: () => Promise<void> | void;
      ignoreBackoff?: boolean;
      resetBackoff?: boolean;
      rethrowControlStop?: boolean;
    },
  ): Promise<TopicCatchUpResult> {
    const chat = (await channelGet(this.store, "SELECT * FROM channel_chats WHERE id=? AND chat_type='group' AND state='active'", chatId));
    const binding = chat ? await this.bindings.active(chatId) : undefined;
    if (!chat || !binding) return { processed_windows: 0, topics_written: 0, skipped: 'binding_inactive' };
    const connector = (await channelGet(this.store, 'SELECT enabled, revision, app_id, installation_tenant FROM channel_connectors WHERE id=?', chat.connector_id));
    if (!connector || !connector.enabled || connector.app_id !== chat.app_id || connector.installation_tenant !== chat.installation_tenant) {
      return { processed_windows: 0, topics_written: 0, skipped: 'connector_disabled' };
    }
    try { await this.bindings.assertUsable(binding); } catch { return { processed_windows: 0, topics_written: 0, skipped: 'binding_unusable' }; }

    const fence = await this.bindings.fence(chatId);
    const projects = scopeProjects(this.store, String(binding.principal_id));
    if (!projects.length) return { processed_windows: 0, topics_written: 0, skipped: 'scope_paused' };
    const modelRow = binding.model_id ? modelCatalog(this.store).model(String(binding.model_id)) : undefined;
    if (!modelRow?.api_key) return { processed_windows: 0, topics_written: 0, skipped: 'model_not_configured' };
    if (modelGaps(this.store, String(modelRow.id), projects).length) return { processed_windows: 0, topics_written: 0, skipped: 'model_unavailable' };
    const model = openModel(this.store, modelRow);
    const modelSig = this.modelSignature(binding.model_id);
    const prevFailedSig = this.failedModelSignatures.get(chatId);
    let resetBackoffOnFailure = Boolean(opts.resetBackoff) || (prevFailedSig !== undefined && modelSig !== '' && prevFailedSig !== modelSig);
    const billedRepo = binding.scope === 'repositories' && projects.length === 1 ? projects[0]! : null;
    const scopes = [bindingScope(String(binding.id)), ...projects];
    const timezone = consolidationSettings(this.store).timezone;
    const namer = await this.members?.namer(chat);
    const maxWindows = trigger === 'nightly' ? 24 : 8;
    const initialRetainedAfter = Number(chat.retained_after ?? 0);
    const initialContextRevision = Number(chat.context_revision ?? 0);
    const initialConnectorRevision = Number(connector.revision ?? 0);

    // Inside a commit's transaction these reads run in it, so the commit sees the same sources it checked.
    const checkHard = async () => {
      if (this.stopped || controller.signal.aborted || opts.externalSignal?.aborted) fail(409, 'topic_summary_cancelled');
      if (trigger !== 'nightly' && safeShutdown.pausing) fail(409, 'topic_summary_paused');
      // The chat and its connector in one read (connector columns are NULL when the connector row is gone).
      const live = (await channelGet(this.store,
        `SELECT h.retained_after,h.context_revision,h.app_id,h.installation_tenant,c.id AS c_id,c.enabled AS c_enabled,c.revision AS c_revision,
                c.app_id AS c_app_id,c.installation_tenant AS c_tenant
         FROM channel_chats h LEFT JOIN channel_connectors c ON c.id=h.connector_id WHERE h.id=? AND h.state='active'`, chatId));
      if (!live
        || Number(live.retained_after ?? 0) !== initialRetainedAfter
        || Number(live.context_revision ?? 0) !== initialContextRevision) {
        return fail(409, 'conversation_source_changed');
      }
      if (live.c_id == null
        || !live.c_enabled
        || Number(live.c_revision ?? 0) !== initialConnectorRevision
        || live.c_app_id !== live.app_id
        || live.c_tenant !== live.installation_tenant) {
        return fail(403, 'channel_connector_disabled');
      }
      const liveBinding = await this.bindings.active(chatId);
      if (!liveBinding) return fail(403, 'channel_service_binding_disabled');
      await this.bindings.assertUsable(liveBinding);
      if (await this.bindings.fence(chatId) !== fence) return fail(409, 'conversation_source_changed');
      const liveProjects = scopeProjects(this.store, String(liveBinding.principal_id));
      if (!liveProjects.length || modelGaps(this.store, model.id, liveProjects).length) return fail(409, 'topic_summary_model_gap');
    };
    const guard = async () => {
      await checkHard();
      await opts.externalGuard?.();
    };

    const sameMessageIds = (a: Json[], b: Json[]): boolean =>
      a.length === b.length && a.every((m, i) => String(m.message_id) === String(b[i]!.message_id));

    let processedWindows = 0;
    let topicsWritten = 0;
    let yielded = false;

    try {
      await guard();
      // Drop any shards/state derived under a superseded authorization fence.
      await channelTransaction(this.store, async () => {
        await checkHard();
        await channelRun(this.store, 'DELETE FROM channel_topic_summaries WHERE chat_id=? AND authorization_fence<>?', chatId, fence);
        // A state row under another fence restarts from scratch; one under this fence stays (the WHERE of the upsert).
        await channelRun(this.store,
          `INSERT INTO channel_topic_summary_state(chat_id,authorization_fence,covered_time,covered_message_id,dirty_from,dirty_to,dirty_revision,last_nightly_day,last_run_at,last_trigger,last_status,last_error,attempts,next_attempt,updated_at)
           VALUES(?,?,0,'',NULL,NULL,0,NULL,0,NULL,NULL,NULL,0,0,?)
           ON CONFLICT(chat_id) DO UPDATE SET authorization_fence=excluded.authorization_fence,covered_time=0,covered_message_id='',
             dirty_from=NULL,dirty_to=NULL,dirty_revision=0,last_nightly_day=NULL,attempts=0,next_attempt=0,last_error=NULL,updated_at=excluded.updated_at
           WHERE channel_topic_summary_state.authorization_fence<>excluded.authorization_fence`,
          chatId, fence, this.clock(),
        );
      });

      // Phase A: refresh dirty windows (recalled / edited / backfilled into existing windows).
      const dirtyWindows = (await channelAll(this.store,
        `SELECT window_id,
                min(CASE WHEN window_start_time>0 THEN window_start_time ELSE start_time END) AS w_start,
                max(CASE WHEN window_end_time>0 THEN window_end_time ELSE end_time END) AS w_end,
                max(window_first_message_id) AS w_first_id,
                max(window_last_message_id) AS w_last_id,
                max(coalesce(dirty_at, updated_at)) AS snapshot_dirty_at
         FROM channel_topic_summaries
         WHERE chat_id=? AND authorization_fence=? AND needs_refresh=1
         GROUP BY window_id
         ORDER BY w_start ASC`,
        chatId, fence,
      ));
      for (const dw of dirtyWindows) {
        if (processedWindows >= maxWindows) break;
        if (trigger === 'idle' && await this.isChatRunning(chatId)) { yielded = true; break; }
        await guard();
        const windowId = String(dw.window_id);
        const wStart = Number(dw.w_start), wEnd = Number(dw.w_end);
        const wFirstId = String(dw.w_first_id || ''), wLastId = String(dw.w_last_id || '');
        const snapshotDirtyAt = Number(dw.snapshot_dirty_at ?? 0);
        const snapshotSourceVersion = await this.ledger.sourceVersion(chatId);
        const messages = await this.ledger.visibleInWindow(
          chatId,
          { fromTime: wStart, toTime: wEnd, fromMessageId: wFirstId || undefined, toMessageId: wLastId || undefined },
          scopes, fence, 400,
        );
        if (!messages.length) {
          await channelTransaction(this.store, async () => {
            await checkHard();
            await this.lockChat(chatId);
            const currentDirty = Number((await channelGet(this.store, 'SELECT coalesce(max(coalesce(dirty_at,0)),0) AS d FROM channel_topic_summaries WHERE chat_id=? AND window_id=?', chatId, windowId))?.d ?? 0);
            if (currentDirty > snapshotDirtyAt) return;
            await channelRun(this.store, 'DELETE FROM channel_topic_summaries WHERE chat_id=? AND window_id=?', chatId, windowId);
          });
          processedWindows++;
          continue;
        }
        const replacementChunks: Array<{ raw: Json[]; anchored: AnchoredTopic[] }> = [];
        let cursorIdx = 0;
        while (cursorIdx < messages.length) {
          const slice = sliceWindowByBytes(messages.slice(cursorIdx, cursorIdx + this.batchMessages), this.batchBytes, timezone, namer);
          if (!slice.raw.length) break;
          const anchored = await this.summarizeWindow(chat, model, billedRepo, windowId, slice.raw, slice.formatted, timezone, namer, controller.signal, opts.externalSignal, guard);
          replacementChunks.push({ raw: slice.raw, anchored });
          cursorIdx += slice.raw.length;
        }
        const nowCommit = this.clock();
        await channelTransaction(this.store, async () => {
          await checkHard();
          await this.lockChat(chatId);
          const currentDirty = Number((await channelGet(this.store, 'SELECT coalesce(max(coalesce(dirty_at,0)),0) AS d FROM channel_topic_summaries WHERE chat_id=? AND window_id=?', chatId, windowId))?.d ?? 0);
          const liveMsgs = await this.ledger.liveInWindow(
            chatId,
            { fromTime: wStart, toTime: wEnd, fromMessageId: wFirstId || undefined, toMessageId: wLastId || undefined },
            scopes, fence, messages.length + 1,
          );
          if (currentDirty > snapshotDirtyAt || await this.mutatedInRange(chatId, snapshotSourceVersion, wStart, wEnd) || !sameMessageIds(liveMsgs, messages)) {
            // Concurrent edit/recall/backfill landed mid-LLM-call; leave dirty for the next pass so stale text never commits.
            return;
          }
          await channelRun(this.store, 'DELETE FROM channel_topic_summaries WHERE chat_id=? AND window_id=?', chatId, windowId);
          for (let ci = 0; ci < replacementChunks.length; ci++) {
            const chunk = replacementChunks[ci]!;
            const chunkWinId = ci === 0 ? windowId : randomId();
            topicsWritten += await this.insertAnchoredTopics(chatId, chunkWinId, fence, chunk.raw, chunk.anchored, nowCommit);
          }
        });
        processedWindows++;
      }

      // Phase B: backfill gaps outside existing windows (`dirty_from..dirty_to`), paginated so gaps >400 messages are never dropped.
      // Strictly clamped to `(covered_time, covered_message_id)` so Phase B never overlaps Phase C on same-millisecond messages.
      const stateAfterDirty = (await channelGet(this.store, 'SELECT * FROM channel_topic_summary_state WHERE chat_id=?', chatId));
      if (!yielded && processedWindows < maxWindows && stateAfterDirty?.dirty_from !== null && stateAfterDirty?.dirty_to !== null) {
        const dirtyFrom = Number(stateAfterDirty!.dirty_from), dirtyTo = Number(stateAfterDirty!.dirty_to);
        const dirtyRevision = Number(stateAfterDirty!.dirty_revision ?? 0);
        const phaseBCoveredTime = Number(stateAfterDirty!.covered_time ?? 0);
        const phaseBCoveredId = String(stateAfterDirty!.covered_message_id ?? '');
        const effectiveDirtyTo = Math.min(dirtyTo, phaseBCoveredTime);
        const effectiveToId = effectiveDirtyTo === phaseBCoveredTime && phaseBCoveredId ? phaseBCoveredId : undefined;
        const existingWindows = (await channelAll(this.store,
          `SELECT DISTINCT window_id,
                  CASE WHEN window_start_time>0 THEN window_start_time ELSE start_time END AS w_start,
                  CASE WHEN window_end_time>0 THEN window_end_time ELSE end_time END AS w_end,
                  window_first_message_id AS w_first_id,
                  window_last_message_id AS w_last_id
           FROM channel_topic_summaries
           WHERE chat_id=? AND authorization_fence=?`,
          chatId, fence,
        ));
        const coveredByWindow = (ts: number, msgId: string) => existingWindows.some(w => {
          const ws = Number(w.w_start), we = Number(w.w_end);
          const wf = String(w.w_first_id || ''), wl = String(w.w_last_id || '');
          const geStart = wf ? (ts > ws || (ts === ws && msgId >= wf)) : ts >= ws;
          const leEnd = wl ? (ts < we || (ts === we && msgId <= wl)) : ts <= we;
          return geStart && leEnd;
        });
        const gapPageLimit = 400;
        let scanTime = dirtyFrom;
        let scanAfterId: string | undefined;
        let advancedFrom: number | null = null;
        let gapExhausted = dirtyFrom > effectiveDirtyTo;
        let abortedGap = false;
        while (!gapExhausted && !yielded && processedWindows < maxWindows) {
          const pageRows = scanAfterId === undefined
            ? await this.ledger.visibleInWindow(
                chatId,
                { fromTime: scanTime, toTime: effectiveDirtyTo, toMessageId: effectiveToId },
                scopes, fence, gapPageLimit + 1,
              )
            : (await this.ledger.visibleAfter(chatId, { created_at: scanTime, message_id: scanAfterId }, scopes, fence, gapPageLimit + 1))
                .filter(m => {
                  const ts = Number(m.created_at);
                  return ts < effectiveDirtyTo || (ts === effectiveDirtyTo && (!effectiveToId || String(m.message_id) <= effectiveToId));
                });
          const hasMoreInGap = pageRows.length > gapPageLimit;
          const page = pageRows.slice(0, gapPageLimit);
          if (!page.length) { gapExhausted = true; break; }
          // Split into contiguous uncovered runs so Phase B windows never span across already-covered windows.
          const runs: Json[][] = [];
          let currentRun: Json[] = [];
          for (const m of page) {
            if (coveredByWindow(Number(m.created_at), String(m.message_id))) {
              if (currentRun.length) { runs.push(currentRun); currentRun = []; }
            } else {
              currentRun.push(m);
            }
          }
          if (currentRun.length) runs.push(currentRun);
          let pageComplete = true;
          for (const uncovered of runs) {
            let idx = 0;
            while (idx < uncovered.length) {
              if (processedWindows >= maxWindows) { pageComplete = false; break; }
              if (trigger === 'idle' && await this.isChatRunning(chatId)) { yielded = true; pageComplete = false; break; }
              await guard();
              const slice = sliceWindowByBytes(uncovered.slice(idx, idx + this.batchMessages), this.batchBytes, timezone, namer);
              if (!slice.raw.length) break;
              const windowId = randomId();
              const wStart = Number(slice.raw[0]!.created_at), wEnd = Number(slice.raw.at(-1)!.created_at);
              const wFirstId = String(slice.raw[0]!.message_id), wLastId = String(slice.raw.at(-1)!.message_id);
              const snapshotSourceVersion = await this.ledger.sourceVersion(chatId);
              const anchored = await this.summarizeWindow(chat, model, billedRepo, windowId, slice.raw, slice.formatted, timezone, namer, controller.signal, opts.externalSignal, guard);
              const nowCommit = this.clock();
              let abortedCommit = false;
              await channelTransaction(this.store, async () => {
                await checkHard();
                await this.lockChat(chatId);
                const liveSpan = await this.ledger.liveInWindow(
                  chatId,
                  { fromTime: wStart, toTime: wEnd, fromMessageId: wFirstId, toMessageId: wLastId },
                  scopes, fence, slice.raw.length + 1,
                );
                if (await this.mutatedInRange(chatId, snapshotSourceVersion, wStart, wEnd) || !sameMessageIds(liveSpan, slice.raw)) {
                  abortedCommit = true;
                  return;
                }
                topicsWritten += await this.insertAnchoredTopics(chatId, windowId, fence, slice.raw, anchored, nowCommit);
              });
              if (abortedCommit) { pageComplete = false; abortedGap = true; break; }
              existingWindows.push({ window_id: windowId, w_start: wStart, w_end: wEnd, w_first_id: wFirstId, w_last_id: wLastId });
              advancedFrom = wEnd;
              processedWindows++;
              idx += slice.raw.length;
            }
            if (!pageComplete) break;
          }
          if (!pageComplete) break;
          const lastInPage = page.at(-1)!;
          scanTime = Number(lastInPage.created_at);
          scanAfterId = String(lastInPage.message_id);
          advancedFrom = scanTime;
          if (!hasMoreInGap) { gapExhausted = true; break; }
        }
        if (gapExhausted && !abortedGap) {
          await channelTransaction(this.store, async () => {
            await checkHard();
            await channelRun(this.store,
              `UPDATE channel_topic_summary_state
               SET dirty_from=NULL, dirty_to=NULL, updated_at=?
               WHERE chat_id=? AND authorization_fence=? AND dirty_from=? AND dirty_to=? AND dirty_revision=?`,
              this.clock(), chatId, fence, dirtyFrom, dirtyTo, dirtyRevision,
            );
          });
        } else if (advancedFrom !== null && advancedFrom > dirtyFrom && !abortedGap) {
          await channelTransaction(this.store, async () => {
            await checkHard();
            await channelRun(this.store,
              `UPDATE channel_topic_summary_state
               SET dirty_from=?, updated_at=?
               WHERE chat_id=? AND authorization_fence=? AND dirty_from=? AND dirty_to=? AND dirty_revision=?`,
              Math.min(advancedFrom, dirtyTo), this.clock(), chatId, fence, dirtyFrom, dirtyTo, dirtyRevision,
            );
          });
        }
      }

      // Phase C: forward unsummarized tail after `(covered_time, covered_message_id)`.
      while (!yielded && processedWindows < maxWindows) {
        if (trigger === 'idle' && await this.isChatRunning(chatId)) { yielded = true; break; }
        await guard();
        const curState = (await channelGet(this.store, 'SELECT covered_time, covered_message_id FROM channel_topic_summary_state WHERE chat_id=?', chatId));
        const coveredTime = Number(curState?.covered_time ?? 0);
        const coveredId = String(curState?.covered_message_id ?? '');
        const candidates = await this.ledger.visibleAfter(chatId, { created_at: coveredTime, message_id: coveredId }, scopes, fence, this.batchMessages);
        if (!candidates.length) break;
        const slice = sliceWindowByBytes(candidates, this.batchBytes, timezone, namer);
        if (!slice.raw.length) break;
        const windowId = randomId();
        const last = slice.raw.at(-1)!;
        const wEnd = Number(last.created_at);
        const snapshotSourceVersion = await this.ledger.sourceVersion(chatId);
        const anchored = await this.summarizeWindow(chat, model, billedRepo, windowId, slice.raw, slice.formatted, timezone, namer, controller.signal, opts.externalSignal, guard);
        const nowCommit = this.clock();
        let mutated = false;
        await channelTransaction(this.store, async () => {
          await checkHard();
          await this.lockChat(chatId);
          // Verify the entire prefix strictly after `(coveredTime, coveredId)` matches `slice.raw`, so a concurrent backfill
          // inserted between the captured watermark and `slice.raw[0]` (or anywhere inside the slice) aborts the stale commit.
          const livePrefix = await this.ledger.liveAfter(
            chatId,
            { created_at: coveredTime, message_id: coveredId },
            scopes, fence, slice.raw.length,
          );
          if (await this.mutatedInRange(chatId, snapshotSourceVersion, coveredTime, wEnd) || !sameMessageIds(livePrefix, slice.raw)) {
            mutated = true;
            return;
          }
          topicsWritten += await this.insertAnchoredTopics(chatId, windowId, fence, slice.raw, anchored, nowCommit);
          await channelRun(this.store,
            `UPDATE channel_topic_summary_state
             SET covered_time=?, covered_message_id=?, last_run_at=?, last_trigger=?, last_status='completed',
                 last_error=NULL, attempts=0, next_attempt=0, updated_at=?
             WHERE chat_id=? AND authorization_fence=? AND covered_time=? AND covered_message_id=?`,
            wEnd, String(last.message_id), nowCommit, trigger, nowCommit, chatId, fence, coveredTime, coveredId,
          );
        });
        if (mutated) break;
        this.failedModelSignatures.delete(chatId);
        resetBackoffOnFailure = false;
        processedWindows++;
      }

      // Record clean completion (and nightly day marker if applicable).
      const nowDone = this.clock();
      await channelTransaction(this.store, async () => {
        await checkHard();
        await channelRun(this.store,
          `UPDATE channel_topic_summary_state
           SET last_run_at=?, last_trigger=?, last_status='completed', last_error=NULL, attempts=0, next_attempt=0,
               last_nightly_day=COALESCE(?, last_nightly_day), updated_at=?
           WHERE chat_id=? AND authorization_fence=?`,
          nowDone, trigger, opts.logicalDay ?? null, nowDone, chatId, fence,
        );
      });
      this.failedModelSignatures.delete(chatId);
      return { processed_windows: processedWindows, topics_written: topicsWritten, ...(yielded ? { yielded: true } : {}) };
    } catch (error: any) {
      const code = String(error?.code ?? error?.message ?? 'topic_summary_failed').slice(0, 120);
      const isControlStop = [
        'topic_summary_cancelled', 'topic_summary_paused', 'conversation_source_changed',
        'channel_service_binding_disabled', 'channel_connector_disabled', 'topic_summary_model_gap',
        'assistant_home_sealed', 'consolidation_cancelled', 'consolidation_stopped',
      ].includes(code);
      if (!isControlStop) {
        if (modelSig) this.failedModelSignatures.set(chatId, modelSig);
        const nowErr = this.clock();
        if (resetBackoffOnFailure) {
          await channelRun(this.store,
            `UPDATE channel_topic_summary_state
             SET last_run_at=?, last_trigger=?, last_status='failed', last_error=?, attempts=1,
                 next_attempt=?::bigint+?::bigint, updated_at=?
             WHERE chat_id=? AND authorization_fence=?`,
            nowErr, trigger, code, nowErr, TOPIC_SUMMARY_BASE_BACKOFF_MS, nowErr, chatId, fence,
          );
        } else {
          // The backoff doubles per earlier attempt (capped); computed from the row's own count, so no read precedes the write.
          await channelRun(this.store,
            `UPDATE channel_topic_summary_state
             SET last_run_at=?, last_trigger=?, last_status='failed', last_error=?, attempts=attempts+1,
                 next_attempt=?::bigint+least(?::bigint, ?::bigint*(1::bigint << least(attempts,?)::int)), updated_at=?
             WHERE chat_id=? AND authorization_fence=?`,
            nowErr, trigger, code, nowErr, TOPIC_SUMMARY_MAX_BACKOFF_MS, TOPIC_SUMMARY_BASE_BACKOFF_MS, MAX_BACKOFF_SHIFT, nowErr, chatId, fence,
          );
        }
      }
      if (opts.rethrowControlStop && isControlStop) throw error;
      return { processed_windows: processedWindows, topics_written: topicsWritten, error: code };
    }
  }

  /** Inside a commit's transaction, after `lockChat`: reads PostgreSQL, where every earlier ledger write has committed. */
  private async mutatedInRange(chatId: string, snapshotSourceVersion: number, fromTime: number, toTime: number): Promise<boolean> {
    return !!await channelGet(this.store,
      `SELECT 1 FROM channel_source_updates u
       JOIN channel_messages m USING(chat_id, message_id)
       WHERE u.chat_id=? AND u.revision>? AND m.created_at>=? AND m.created_at<=?
       LIMIT 1`,
      chatId, snapshotSourceVersion, fromTime, toTime,
    );
  }

  /** Ledger writes of the chat lock its row first: a commit holding it sees every message write before it. */
  private async lockChat(chatId: string): Promise<void> {
    await channelGet(this.store, 'SELECT 1 FROM channel_chats WHERE id=? FOR UPDATE', chatId);
  }

  private async insertAnchoredTopics(
    chatId: string,
    windowId: string,
    fence: string,
    windowMessages: Json[],
    anchored: AnchoredTopic[],
    now: number,
  ): Promise<number> {
    if (!anchored.length || !windowMessages.length) return 0;
    const first = windowMessages[0]!, last = windowMessages.at(-1)!;
    const wStart = Number(first.created_at), wEnd = Number(last.created_at);
    const wFirstId = String(first.message_id), wLastId = String(last.message_id);
    for (const topic of anchored) {
      const id = randomId();
      const sealed = this.store.secrets.seal(topic.payload as unknown as Json, 'channel-topic-summary:' + chatId + ':' + id);
      await channelRun(this.store,
        `INSERT INTO channel_topic_summaries(
           id,chat_id,window_id,authorization_fence,topic_date,start_time,end_time,
           first_message_id,last_message_id,window_start_time,window_end_time,
           window_first_message_id,window_last_message_id,message_count,
           needs_refresh,refresh_reason,dirty_at,created_at,updated_at,payload
         ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,NULL,NULL,?,?,?)`,
        id, chatId, windowId, fence, topic.topic_date, topic.start_time, topic.end_time,
        topic.first_message_id, topic.last_message_id, wStart, wEnd, wFirstId, wLastId,
        topic.message_count, now, now, sealed,
      );
    }
    return anchored.length;
  }

  private async summarizeWindow(
    chat: Row,
    model: RuntimeModel,
    billedRepo: string | null,
    windowId: string,
    windowMessages: Json[],
    formattedMessages: Json[],
    timezone: string,
    namer: ((person: { id: string; tenant: string }) => string | undefined) | undefined,
    localSignal: AbortSignal,
    externalSignal: AbortSignal | undefined,
    guard: () => Promise<void>,
  ): Promise<AnchoredTopic[]> {
    const capMax = Number(model.capabilities?.max_output_tokens ?? 0);
    const contextWindow = Number(model.capabilities?.context_window ?? 0);
    const initialMaxOutputTokens = capMax > 0 ? Math.min(MAX_TOPIC_OUTPUT_TOKENS, capMax) : MAX_TOPIC_OUTPUT_TOKENS;
    const retryMaxOutputTokens = capMax > 0 ? Math.min(MAX_TOPIC_RETRY_OUTPUT_TOKENS, capMax) : MAX_TOPIC_RETRY_OUTPUT_TOKENS;
    const taskRow: Row = {
      id: `topic-summary:${chat.id}:${windowId}`,
      repository_id: billedRepo,
      service_role_id: groupAssistant,
      kind: 'channel.topic_summary',
      conversation_id: String(chat.id),
    };
    const redactor = new Redactor();
    let reasoningEffortAllowed = model.capabilities?.reasoning === true;
    let requestSeq = 0;

    const executeAttempt = async (
      userPayload: string,
      requestedMaxOutputTokens: number,
      withReasoningEffort: boolean,
    ) => {
      const attemptController = new AbortController();
      const onAbort = () => attemptController.abort();
      localSignal.addEventListener('abort', onAbort, { once: true });
      externalSignal?.addEventListener('abort', onAbort, { once: true });
      if (localSignal.aborted || externalSignal?.aborted) attemptController.abort();
      const timer = setTimeout(() => attemptController.abort(), this.requestTimeoutMs);
      timer.unref?.();
      const seq = ++requestSeq;
      const baseBody = {
        messages: [
          { role: 'system', content: TOPIC_SUMMARY_SYSTEM_PROMPT },
          { role: 'user', content: userPayload },
        ],
        temperature: 0.2,
      };
      try {
        return await requestModel({
          store: this.store,
          task: taskRow,
          model,
          redactor,
          body: withReasoningEffort ? { ...baseBody, reasoning_effort: 'low' } : baseBody,
          requestId: `${windowId}:${withReasoningEffort ? 'r' : 'c'}${seq}`,
          guard,
          maxOutputTokens: requestedMaxOutputTokens,
          executionSignal: attemptController.signal,
        });
      } finally {
        clearTimeout(timer);
        localSignal.removeEventListener('abort', onAbort);
        externalSignal?.removeEventListener('abort', onAbort);
      }
    };

    const callModel = async (userPayload: string, requestedMaxOutputTokens: number) => {
      if (!reasoningEffortAllowed) {
        return await executeAttempt(userPayload, requestedMaxOutputTokens, false);
      }
      try {
        return await executeAttempt(userPayload, requestedMaxOutputTokens, true);
      } catch (error) {
        if (
          error instanceof TaskError
          && (error.code === 'model_http_400' || error.code === 'model_http_422')
          && !isContextOverflowMessage(error.detail)
        ) {
          reasoningEffortAllowed = false;
          return await executeAttempt(userPayload, requestedMaxOutputTokens, false);
        }
        throw error;
      }
    };

    const summarizeBatch = async (
      batchRaw: Json[],
      batchFormatted: Json[],
      budget: number,
      allowBudgetBoost: boolean,
      splitDepth: number,
      overflowSplitBudget = budget,
    ): Promise<AnchoredTopic[]> => {
      const userPayload = JSON.stringify({
        chat_name: String(chat.display_name || chat.chat_id || ''),
        timezone,
        message_count: batchFormatted.length,
        messages: batchFormatted,
      });
      const effectiveBudget = fitOutputBudget(budget, contextWindow, userPayload);
      const splitAndSummarize = async (nextBudget: number): Promise<AnchoredTopic[]> => {
        const mid = Math.ceil(batchRaw.length / 2);
        const left = await summarizeBatch(
          batchRaw.slice(0, mid),
          batchFormatted.slice(0, mid),
          nextBudget,
          false,
          splitDepth + 1,
        );
        const right = await summarizeBatch(
          batchRaw.slice(mid),
          batchFormatted.slice(mid),
          nextBudget,
          false,
          splitDepth + 1,
        );
        return [...left, ...right];
      };

      let response;
      try {
        response = await callModel(userPayload, effectiveBudget);
      } catch (error) {
        if (
          error instanceof TaskError
          && (error.code === 'model_http_400' || error.code === 'model_http_422')
          && isContextOverflowMessage(error.detail)
          && splitDepth < MAX_TRUNCATION_SPLIT_DEPTH
          && batchRaw.length > 1
        ) {
          return await splitAndSummarize(overflowSplitBudget);
        }
        throw error;
      }

      const content = String(response.value?.choices?.[0]?.message?.content ?? '');
      try {
        const parsed = parseTopicJson(content);
        return anchorTopics(parsed.topics, batchRaw, timezone, configuredRedactor(this.store), namer);
      } catch (parseError) {
        if (!isOutputTruncated(response.value, response.max_output_tokens)) {
          throw parseError;
        }
        const providerCappedLower = response.max_output_tokens < effectiveBudget;
        const boostedBudget = fitOutputBudget(retryMaxOutputTokens, contextWindow, userPayload);
        if (allowBudgetBoost && !providerCappedLower && boostedBudget > effectiveBudget) {
          try {
            return await summarizeBatch(batchRaw, batchFormatted, boostedBudget, false, splitDepth, budget);
          } catch (boostError) {
            if (
              boostError instanceof TaskError
              && (boostError.code === 'model_http_400' || boostError.code === 'model_http_422')
              && splitDepth < MAX_TRUNCATION_SPLIT_DEPTH
              && batchRaw.length > 1
            ) {
              return await splitAndSummarize(budget);
            }
            throw boostError;
          }
        }
        if (splitDepth < MAX_TRUNCATION_SPLIT_DEPTH && batchRaw.length > 1) {
          const nextBudget = providerCappedLower ? response.max_output_tokens : budget;
          return await splitAndSummarize(nextBudget);
        }
        throw new Error('topic_summary_output_truncated');
      }
    };

    return await summarizeBatch(windowMessages, formattedMessages, initialMaxOutputTokens, true, 0);
  }
}
