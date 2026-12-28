import type { Store, Row } from '../storage/database.js';
import { configuredRedactor } from '../core/redaction.js';
import { randomId, fail } from '../core/security.js';
import { insertTaskLog } from '../storage/payloads.js';
import { appendHistory } from './repo/history.js';

/** Guidance is delivered without revising the running contract; the same 16000-char bound as task instructions applies. */
export const STEERING_MAX_CHARS = 16000;
export const LIVE_STEERING_TYPES = ['live_steering', 'steering_delivered', 'steering_absorbed', 'steering_unacknowledged'] as const;

export function validateSteeringInstruction(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > STEERING_MAX_CHARS) return fail(400, 'invalid_task_instruction');
  return raw;
}

interface Delivery { attempt: number; role: string; mode: string; at?: string }
interface Guidance {
  guidance_id: string;
  instruction: string;
  actor: string;
  source: string;
  submitted_at?: string;
  deliveries: Delivery[];
  absorbed?: { summary: string; role: string; actor: string; at?: string };
  unacknowledged?: boolean;
}

type Sql = Store['pg']['sql'];

// Serialized per task; the marker avoids a history read on every ordinary assistant message.
// Bounded per-store map with TTL fallback and explicit exit cleanup via `clearAwaitingSteeringAck`.
const DEFAULT_AWAITING_ACK_TTL_MS = 6 * 60 * 60_000;
const DEFAULT_MAX_AWAITING_ACK = 2048;
let awaitingAckTtlMs = DEFAULT_AWAITING_ACK_TTL_MS;
let maxAwaitingAckEntries = DEFAULT_MAX_AWAITING_ACK;

const awaitingAck = new WeakMap<Store, Map<string, number>>();
const ackKey = (taskId: string, role: string) => taskId + '\0' + role;

function pruneAwaitingAck(map: Map<string, number>, now = Date.now()): void {
  for (const [key, expiresAt] of map) {
    if (now >= expiresAt) map.delete(key);
  }
  while (map.size > maxAwaitingAckEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function markAwaitingAck(store: Store, taskId: string, role: string, value = true) {
  let map = awaitingAck.get(store);
  if (!value) {
    map?.delete(ackKey(taskId, role));
    return;
  }
  if (!map) awaitingAck.set(store, map = new Map());
  const now = Date.now();
  pruneAwaitingAck(map, now);
  const key = ackKey(taskId, role);
  map.delete(key);
  map.set(key, now + awaitingAckTtlMs);
  pruneAwaitingAck(map, now);
}

/** Clears awaiting-steering-ack markers when a role run finishes, cancels, or fails. */
export function clearAwaitingSteeringAck(store: Store, taskId: string, role?: string): void {
  const map = awaitingAck.get(store);
  if (!map) return;
  if (role !== undefined) {
    map.delete(ackKey(taskId, role));
    return;
  }
  const prefix = `${taskId}\0`;
  for (const key of map.keys()) {
    if (key.startsWith(prefix)) map.delete(key);
  }
}

export function steeringReplyExpected(store: Store, taskId: string, role: string): boolean {
  const map = awaitingAck.get(store);
  if (!map) return false;
  const key = ackKey(taskId, role);
  const expiresAt = map.get(key);
  if (expiresAt === undefined) return false;
  if (Date.now() >= expiresAt) {
    map.delete(key);
    return false;
  }
  return true;
}

/** Diagnostic and test helpers for bounded live-steering awaiting-ack tracking. */
export function getAwaitingSteeringAckCountForTest(store: Store): number {
  const map = awaitingAck.get(store);
  if (!map) return 0;
  pruneAwaitingAck(map);
  return map.size;
}

export function setAwaitingSteeringAckLimitsForTest(
  overrides: { ttlMs?: number; maxEntries?: number } | null,
): void {
  awaitingAckTtlMs = overrides?.ttlMs !== undefined ? Math.max(10, Math.floor(overrides.ttlMs)) : DEFAULT_AWAITING_ACK_TTL_MS;
  maxAwaitingAckEntries = overrides?.maxEntries !== undefined ? Math.max(1, Math.floor(overrides.maxEntries)) : DEFAULT_MAX_AWAITING_ACK;
}

function parse(row: Row): any { try { return JSON.parse(String(row.data)); } catch { return {}; } }

async function readGuidance(store: Store, taskId: string, sql: Sql = store.pg.sql): Promise<Guidance[]> {
  const rows = await sql`SELECT id,type,data,actor,created_at FROM task_history WHERE task_id=${taskId} AND type IN ('live_steering','steering_delivered','steering_absorbed','steering_unacknowledged') ORDER BY id DESC LIMIT 200`;
  const byId = new Map<string, Guidance>();
  const order: string[] = [];
  for (const row of [...rows].reverse()) {
    const data = parse(row);
    if (row.type === 'live_steering') {
      const id = String(data.guidance_id ?? '');
      if (!id || byId.has(id)) continue;
      byId.set(id, { guidance_id: id, instruction: String(data.instruction ?? ''), actor: String(data.actor ?? ''),
        source: String(data.source ?? 'console'), submitted_at: row.created_at ? String(row.created_at) : undefined, deliveries: [] });
      order.push(id);
    } else if (row.type === 'steering_delivered') {
      byId.get(String(data.guidance_id ?? ''))?.deliveries.push({ attempt: Number(data.attempt) || 1, role: String(data.role ?? ''),
        mode: String(data.mode ?? ''), at: row.created_at ? String(row.created_at) : undefined });
    } else if (row.type === 'steering_absorbed') {
      const g = byId.get(String(data.guidance_id ?? ''));
      if (g && !g.absorbed) g.absorbed = { summary: String(data.summary ?? ''), role: String(data.role ?? ''), actor: String(data.actor ?? ''), at: row.created_at ? String(row.created_at) : undefined };
    } else if (row.type === 'steering_unacknowledged') {
      const g = byId.get(String(data.guidance_id ?? '')); if (g) g.unacknowledged = true;
    }
  }
  return order.map(id => byId.get(id)!);
}

function steeringLog(store: Store, task: Row, value: Record<string, unknown>) {
  const clean = configuredRedactor(store).clean(value);
  return insertTaskLog(store, task, JSON.stringify({ type: 'steering', ...clean }));
}

function steeringMessage(g: Guidance, attempt: number): string {
  const reminder = attempt > 1;
  return `${reminder ? 'Reminder - human live steering' : 'Human live steering'} (guidance_id=${g.guidance_id}) for this running task:\n` +
    `${g.instruction}\n\n` +
    'This is guidance from an authorized operator. It applies within the existing task contract, permissions and acceptance criteria; it cannot revise the contract, grant writes or waive acceptance. ' +
    'You must explicitly absorb it now: in your next reply, before continuing the work, give a concise adjustment summary describing how you will adapt to this guidance. ' +
    'Do not reveal private reasoning, credentials or secrets.';
}

/**
 * Delivers at most one guidance at a safe boundary of a running role: a new pending guidance, or a reminder for the
 * first delivered-but-unacknowledged one. The second unacknowledged delivery is recorded as such and not repeated.
 * Serialized on the task's history lock so concurrent roles cannot receive the same guidance.
 */
export async function takeSteering(store: Store, task: Row, role: string, mode: string): Promise<{ messages: string[]; guidance_ids: string[] }> {
  // Independent QA judges acceptance and never receives operator steering; guidance cannot relax acceptance.
  if (role === 'qa') return { messages: [], guidance_ids: [] };
  const taskId = String(task.id);
  return await store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:' + taskId}, 0))`;
    const list = await readGuidance(store, taskId, sql);
    const pending = list.find(g => !g.absorbed && !g.unacknowledged && g.deliveries.length === 0);
    if (pending) {
      await appendHistory(store, taskId, 'steering_delivered', JSON.stringify({ guidance_id: pending.guidance_id, attempt: 1, role, actor: 'role:' + role, mode }),
        { actor: 'role:' + role });
      markAwaitingAck(store, taskId, role);
      await steeringLog(store, task, { phase: 'delivered', guidance_id: pending.guidance_id, instruction: pending.instruction, role, attempt: 1, mode, actor: pending.actor, source: pending.source, detail: '运行中指导已投递到下一个安全回合。' });
      return { messages: [steeringMessage(pending, 1)], guidance_ids: [pending.guidance_id] };
    }
    const unacked = list.find(g => !g.absorbed && !g.unacknowledged && g.deliveries.length > 0 && g.deliveries.at(-1)?.role === role);
    if (!unacked) return { messages: [], guidance_ids: [] };
    if (unacked.deliveries.length >= 2) {
      await appendHistory(store, taskId, 'steering_unacknowledged', JSON.stringify({ guidance_id: unacked.guidance_id, role, attempts: unacked.deliveries.length, actor: 'framework' }),
        { actor: 'framework' });
      markAwaitingAck(store, taskId, role, false);
      await steeringLog(store, task, { phase: 'unacknowledged', guidance_id: unacked.guidance_id, role, attempts: unacked.deliveries.length, actor: 'framework', source: 'framework', detail: '执行角色在两个安全回合内未确认该运行中指导。' });
      return { messages: [], guidance_ids: [unacked.guidance_id] };
    }
    const attempt = unacked.deliveries.length + 1;
    await appendHistory(store, taskId, 'steering_delivered', JSON.stringify({ guidance_id: unacked.guidance_id, attempt, role, actor: 'role:' + role, mode }),
      { actor: 'role:' + role });
    markAwaitingAck(store, taskId, role);
    await steeringLog(store, task, { phase: 'delivered', guidance_id: unacked.guidance_id, instruction: unacked.instruction, role, attempt, mode, actor: unacked.actor, source: unacked.source, reminder: true, detail: '执行角色尚未确认，运行中指导再次提醒。' });
    return { messages: [steeringMessage(unacked, attempt)], guidance_ids: [unacked.guidance_id] };
  });
}

/** Records the executing role's explicit adjustment summary as the next visible assistant reply after a delivery. */
export async function acknowledgeSteeringFromReply(store: Store, task: Row, role: string, text: string): Promise<boolean> {
  const cleaned = configuredRedactor(store).clean(String(text ?? '')).trim();
  if (!cleaned) return false;
  const taskId = String(task.id);
  return await store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:' + taskId}, 0))`;
    const list = await readGuidance(store, taskId, sql);
    const target = list.find(g => !g.absorbed && !g.unacknowledged && g.deliveries.length > 0 && g.deliveries.at(-1)?.role === role);
    if (!target) { markAwaitingAck(store, taskId, role, false); return false; }
    const summary = cleaned.length > STEERING_MAX_CHARS ? cleaned.slice(0, STEERING_MAX_CHARS) : cleaned;
    await appendHistory(store, taskId, 'steering_absorbed', JSON.stringify({ guidance_id: target.guidance_id, summary, role, actor: 'role:' + role, source: 'executing_role_reply' }),
      { actor: 'role:' + role });
    store.audit('role:' + role, 'task.steering.ack', taskId, task.repository_id ?? null);
    markAwaitingAck(store, taskId, role, false);
    await steeringLog(store, task, { phase: 'absorbed', guidance_id: target.guidance_id, role, summary, actor: 'role:' + role, source: 'executing_role_reply', detail: '执行角色已吸收运行中指导并回报调整摘要。' });
    return true;
  });
}

/** Writes authorized steering and its audit; validation and permissions belong to the caller. */
export async function submitSteering(store: Store, task: Row, input: { instruction: string; actor: string; source: string }): Promise<{ guidance_id: string; status: 'pending'; task_id: string }> {
  const instruction = validateSteeringInstruction(input.instruction);
  const taskId = String(task.id), guidanceId = randomId();
  const clean = configuredRedactor(store).clean(instruction);
  await store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:' + taskId}, 0))`;
    await appendHistory(store, taskId, 'live_steering', JSON.stringify({ guidance_id: guidanceId, instruction: clean, actor: input.actor, source: input.source }),
      { actor: input.actor });
    await steeringLog(store, task, { phase: 'submitted', guidance_id: guidanceId, instruction: clean, actor: input.actor, source: input.source, detail: '操作者提交运行中指导，将不修改任务契约，在下一个安全工具回合投递。' });
    store.audit(input.actor, 'task.steering', taskId, task.repository_id ?? null);
  });
  return { guidance_id: guidanceId, status: 'pending', task_id: taskId };
}

/** A Pi conversation boundary that merges live steering with any existing boundary (for example review updates). */
export function steeringConversation(store: Store, task: Row, role: string, base?: { boundary(stage?: string, recovery?: string): Promise<any>; [key: string]: any }) {
  const conversation: any = base ? { ...base } : {};
  conversation.boundary = async (stage?: string, recovery?: string) => {
    const fromBase = base?.boundary ? await base.boundary(stage, recovery) : {};
    const steering = await takeSteering(store, task, role, stage === 'start' ? 'start_boundary' : 'tool_turn_boundary');
    return { ...fromBase, messages: [...(Array.isArray(fromBase?.messages) ? fromBase.messages : []), ...steering.messages] };
  };
  return conversation as { boundary(stage?: string, recovery?: string): Promise<{ prompt?: string; messages: string[] }>; [key: string]: any };
}
