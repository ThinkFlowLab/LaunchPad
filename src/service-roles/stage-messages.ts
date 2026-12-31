import type { Json } from '../core/security.js';
import { formatReplyTargetObservation, replyTargetProperties, type ResolvedReplyTarget } from '../channels/reply-target.js';

// Staged messages (#435): while a turn runs, a service role may post messages to its conversation.
// This is a default capability of interactive service role turns and group scheduled timer turns (no permission item,
// no approval); private timers, event subscription callbacks and task-result callbacks omit send_message (#1367, #1544, #379).
// Each turn may send `stageMessageLimit`, plus one for each new message or scheduled timer merged into the turn (#458, #379);
// a further call is refused as an observation and never ends the turn. The final answer (the reply without tool calls) and
// every selected attachment are still sent once, when the turn ends (unless the turn ends through stay_silent).
export const stageMessageLimit = 10;
const maxChars = 4000;
export const sendMessageName = 'send_message';
/** Shared credential-redaction safety rule kept even in turns without progress messages (such as timer turns). */
export const credentialSafetyInstructions = ' Do not paste environment variables or real credentials into public comments, issues, pull requests or messages.';
// When to send (#453): announce long work before starting it, then report only what is worth knowing. A turn that may end
// silently sends nothing until it knows it will answer.
const allowance = `At most ${stageMessageLimit} per turn, plus one for each new message merged into the turn; further calls are refused and the turn continues.`;
const scheduledAllowance = `At most ${stageMessageLimit} per turn, plus one for each new message or scheduled timer merged into the turn; further calls are refused and the turn continues.`;
const baseDescription = `Send a progress message to the current conversation now and keep working. Before work that will take a while (several tool calls, searches across repositories or files, log investigation, commands on a computer), send one short message saying what you are about to do. After that, send one only when there is something worth knowing: a key finding, new evidence or an intermediate conclusion. Never send a message without substance, such as "still working", "仍在执行" or "请稍候", and never repeat a progress message in your final answer. When the turn may end without an answer (a group message without an @ to you), send nothing until you know you will answer. ${allowance} Text only (Markdown allowed, at most ${maxChars} characters); attachments are sent only with your final answer. Your final answer, the reply you give without tool calls, is still sent automatically when the turn ends: never use this tool for it.`;
const scheduledDescription = `Send a completed, independent result message to this group now and keep working. Use this when the turn handles multiple scheduled timers (or a timer together with a group member's request) or naturally separate deliverables so each independent task goes out as its own clean Feishu message instead of being forced into one combined message. Clearly name which scheduled task or topic the message is for. Never send opening announcements, preambles, or empty progress chatter such as "starting", "fetching data", "still working", "正在查询", "仍在执行", or "请稍候". ${scheduledAllowance} Text only (Markdown allowed, at most ${maxChars} characters). Use your final reply for the last result (or a single staged set_feishu_card), or call stay_silent when all needed messages have already been sent and nothing else remains to report.`;
const textParameter = { type: 'string', minLength: 1, maxLength: maxChars, description: 'What you are about to do, or a key finding, new evidence or intermediate conclusion, for the people in this conversation.' };
const scheduledTextParameter = { type: 'string', minLength: 1, maxLength: maxChars, description: 'A completed, self-contained result message for one scheduled task or topic in this group (never empty progress chatter).' };
export const sendMessageTool = { type: 'function', function: { name: sendMessageName,
  description: baseDescription,
  parameters: { type: 'object', properties: { text: textParameter },
    required: ['text'], additionalProperties: false } } };
export const scheduledSendMessageTool = { type: 'function', function: { name: sendMessageName,
  description: scheduledDescription,
  parameters: { type: 'object', properties: { text: scheduledTextParameter },
    required: ['text'], additionalProperties: false } } };
export const feishuSendMessageTool = { type: 'function', function: { name: sendMessageName,
  description: `${baseDescription} Optional reply_to_message_id, thread_id, and reply_in_thread let you reply to a specific Feishu message or thread (otherwise this message posts directly to the main chat stream; the platform never auto-attaches a reply target). You may also use this tool to deliver targeted answers to separate people or threads within one turn.`,
  parameters: { type: 'object', properties: { text: textParameter, ...replyTargetProperties },
    required: ['text'], additionalProperties: false } } };
/** The same contract for the system prompt, so the model knows when to send and the limit before it calls the tool. */
export function makeStageMessageInstructions(surface: 'direct' | 'platform_call' = 'direct'): string {
  const ref = surface === 'platform_call' ? 'platform_call (feishu/send_message)' : sendMessageName;
  return `${credentialSafetyInstructions} Keep people informed with ${ref} while you work: before work that will take a while (several tool calls, searches across repositories or files, log investigation, commands on a computer), first send one short message saying what you are about to do, so nobody waits in silence. While working, send another only for a key finding, new evidence or an intermediate conclusion; never send messages without substance such as "still working", "仍在执行" or "请稍候", and do not repeat them in your final answer. When the turn may end without an answer (a group message without an @ to you), send nothing until you know you will answer. ${allowance} Attachments go only with your final answer, and your final answer (the reply without tool calls) is sent automatically at the end of the turn.`;
}
/** Multi-message result contract for group scheduled timer turns (#379): no empty progress chatter, separate result messages allowed. */
export function makeScheduledStageMessageInstructions(surface: 'direct' | 'platform_call' = 'direct'): string {
  const ref = surface === 'platform_call' ? 'platform_call (feishu/send_message)' : sendMessageName;
  return `${credentialSafetyInstructions} You have ${ref} available to post completed, independent result messages to this group during this timer turn (never for opening announcements or empty progress chatter such as "starting", "fetching data", "still working", "正在查询", "仍在执行", or "请稍候"). ${scheduledAllowance}`;
}
export const stageMessageInstructions = makeStageMessageInstructions('direct');
export const scheduledStageMessageInstructions = makeScheduledStageMessageInstructions('direct');

export interface StageMessageLimitReached {
  limitReached: true;
  sent: number;
}
export interface StageMessagePosted {
  limitReached?: false;
  sequence: number;
  remaining: number;
}
export type StageMessageCommitResult = StageMessagePosted | StageMessageLimitReached;

/**
 * Serializes async operations within a single turn in FIFO order.
 * A rejection from one call never poisons subsequent queued calls.
 */
export function createStageMessageQueue(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
}

function stageMessageLimitResponse(sent: number): Json {
  return {
    error: 'stage_message_limit',
    sent: false,
    sent_count: sent,
    remaining: 0,
    detail: `This turn already sent ${sent} progress messages, the most allowed now (each new message merged into the turn allows one more); nothing was sent. Continue the work and give the conclusion in your final answer, which is still sent automatically.`,
  };
}

function stageMessageSentResponse(sequence: number, remaining: number, target?: ResolvedReplyTarget): Json {
  return {
    sent: true,
    sequence,
    remaining,
    ...(target ? { reply_target: formatReplyTargetObservation(target) } : {}),
    notice: (remaining ? `${remaining} more progress messages may be sent in this turn.` : 'That was the last progress message allowed in this turn unless new messages are merged into it.') + ' Your final answer is still sent automatically when the turn ends.',
  };
}

/**
 * Validates one send_message call, resolves an optional Feishu reply target, and delegates limit checking,
 * sequence allocation, queueing and persistence to `commit` so callers can execute them atomically (e.g. inside
 * a serialized per-turn queue and database transaction).
 */
export async function stageMessageAtomic(
  args: unknown,
  commit: (text: string, target?: ResolvedReplyTarget) => StageMessageCommitResult | Promise<StageMessageCommitResult>,
  redact: (value: string) => string,
  resolveTarget?: (input: Json) => ({ target: ResolvedReplyTarget | null } | { error: string; detail: string }) | Promise<{ target: ResolvedReplyTarget | null } | { error: string; detail: string }>,
  toolRef: string = sendMessageName,
): Promise<Json> {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args as Json : null;
  const allowedKeys = resolveTarget ? new Set(['text', 'reply_to_message_id', 'thread_id', 'reply_in_thread']) : new Set(['text']);
  if (!input || Object.keys(input).some(key => !allowedKeys.has(key)) || typeof input.text !== 'string' || !input.text.trim() || input.text.length > maxChars)
    return { error: 'invalid_arguments', detail: `${toolRef} takes one non-empty text of at most ${maxChars} characters${resolveTarget ? ' (plus optional reply_to_message_id, thread_id, reply_in_thread)' : ''}.` };
  let target: ResolvedReplyTarget | undefined;
  if (resolveTarget) {
    const resolved = await resolveTarget(input);
    if ('error' in resolved) return resolved;
    target = resolved.target ?? undefined;
  }
  const outcome = await commit(redact(input.text), target);
  if (outcome.limitReached) return stageMessageLimitResponse(outcome.sent);
  return stageMessageSentResponse(outcome.sequence, outcome.remaining, target);
}

/**
 * Answers one send_message call. `sent` counts this turn's delivered progress messages (or reads the latest count lazily)
 * and `limit` is what the turn allows now; `post` records and queues the redacted text (and optional resolved Feishu reply
 * target) with its 1-based sequence and throws when the turn's source no longer allows sending (that ends the turn).
 */
export async function stageMessage(
  args: unknown,
  sent: number | (() => number | Promise<number>),
  post: (text: string, sequence: number, target?: ResolvedReplyTarget) => void | Promise<void>,
  redact: (value: string) => string,
  limit: number | (() => number) = stageMessageLimit,
  resolveTarget?: (input: Json) => ({ target: ResolvedReplyTarget | null } | { error: string; detail: string }) | Promise<{ target: ResolvedReplyTarget | null } | { error: string; detail: string }>,
  toolRef: string = sendMessageName,
): Promise<Json> {
  return stageMessageAtomic(args, async (text, target) => {
    const count = typeof sent === 'function' ? await sent() : sent;
    const effectiveLimit = typeof limit === 'function' ? limit() : limit;
    if (count >= effectiveLimit) return { limitReached: true, sent: count };
    const sequence = count + 1, remaining = Math.max(0, effectiveLimit - sequence);
    await post(text, sequence, target);
    return { sequence, remaining };
  }, redact, resolveTarget, toolRef);
}
