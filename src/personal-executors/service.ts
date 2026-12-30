import { createHmac, randomBytes } from 'node:crypto';
import type { Row, Store } from '../storage/database.js';
import { digest, fail, fields, randomId, text, type Json } from '../core/security.js';
import { resolvePrincipalActor, type ActorContext } from '../identity/authorization.js';
import { managementTools, obj, str, validate } from '../management/catalog.js';
import type { ManagementAgent } from '../management/agent.js';
import { setMessageState } from '../management/repo.js';
import { configuredRedactor } from '../core/redaction.js';
import { permitsManagement } from '../roles/permissions.js';
import { managementAssistant, serviceRole } from '../service-roles/roles.js';
import { readResourceBytes } from '../management/resources.js';

// The personal local harness (#56): a companion process on the user's own machine runs their locally installed and
// logged-in Codex or Claude Code CLI for web management-assistant turns. The control plane keeps the conversation,
// messages, receipts, stop and audit; the device keeps the CLI. A turn routed here never runs on platform Pi and never
// falls back to it: when the device is offline, busy or revoked the message settles as failed with an explicit error
// code, so the console shows what to fix instead of quietly answering from another engine.
//
// Only web console turns route here (the `origin:'web'` call in ManagementApi). Feishu private chats, timers and
// event subscriptions keep platform Pi: those origins cannot assume the owner's own machine is the executor, and a
// message that changed engines between rounds would answer with another executor's context.
//
// Device text is untrusted: every string a device sends is redacted (configuredRedactor) before it becomes a
// management event, and the agent's own event pipeline scrubs profile data and trace noise on top. Tool calls the
// device requests are executed by this process with the turn's authorization snapshot; the device itself never holds
// a GitHub write credential or a model key.

/** A pairing code lives ten minutes and is consumed by the first device that presents it. */
export const pairingTtlMs = 10 * 60_000;
/** A turn lease is renewed by every device write; silent past it, the turn is fenced as lease-lost. */
export const leaseMs = 45_000;
/** A device unseen this long is offline, and a queued turn for it settles as failed. */
export const offlineMs = 45_000;
/** How long a device's turn poll waits before answering empty. */
export const pollTimeoutMs = 25_000;
/** Pairing creations per principal per minute. */
const pairingRate = 5;
/** The protocol both sides speak; a device that cannot is refused before it pairs. */
const protocolVersion = 1;
/** Failure codes a device may report for its own CLI; anything else is recorded as device_error. */
const deviceFailureCodes = ['cli_not_found', 'cli_login_required', 'cli_error', 'cli_timeout', 'cli_empty_answer', 'device_error'];
/** Device event types, mapped onto the management event stream. */
const deviceEventTypes = ['started', 'text', 'message', 'tool_progress', 'answer', 'completed', 'failed', 'interrupted'];
/** Tools a device turn may ask the platform to execute: the management assistant's own query and command entry points. */
const deviceToolNames = ['management_query', 'management_command'];
/** Message states a device turn may still write under. */
const liveMessageStates = ['queued', 'pending', 'running'];

const pairSchema = obj({
  pairing_token: { ...str, maxLength: 64 },
  // The harness the paired companion actually runs: the console row is a guess until the device states its own.
  harness: { type: 'string', enum: ['codex', 'claude_code'] },
  cli_version: { ...str, maxLength: 120 },
  protocol_version: { type: 'integer', minimum: protocolVersion, maximum: protocolVersion },
}, ['pairing_token', 'harness']);
const helloSchema = obj({
  cli_version: { ...str, maxLength: 120 },
  protocol_version: { type: 'integer', minimum: protocolVersion, maximum: protocolVersion },
}, []);
// One event carries one bounded piece of text: `delta` at most 8,000 characters, `text` at most 32,000, and neither may
// be empty. A CLI answer is routinely longer than that, so the device splits what it streams (`text` events) and sends a
// final answer that does not fit as `answer` parts followed by a `completed` that carries no text; the reply is then
// assembled from those parts. A device that ignores the limits is refused, and the 409 below tells it which seq the
// server still expects so it can settle the turn instead of retrying a rejected event forever (#56 review).
const eventSchema = obj({
  epoch: { type: 'integer', minimum: 0 },
  lease_token: { ...str, maxLength: 128 },
  seq: { type: 'integer', minimum: 1 },
  type: { type: 'string', enum: deviceEventTypes },
  delta: { ...str, maxLength: 8000 },
  text: { ...str, maxLength: 32_000 },
  notice: { ...str, maxLength: 1000 },
  code: { type: 'string', enum: deviceFailureCodes },
  reason: { ...str, maxLength: 400 },
}, ['epoch', 'lease_token', 'seq', 'type']);
const toolSchema = obj({
  epoch: { type: 'integer', minimum: 0 },
  lease_token: { ...str, maxLength: 128 },
  call_id: { ...str, maxLength: 120 },
  name: { type: 'string', enum: deviceToolNames },
  arguments: { type: 'object' },
}, ['epoch', 'lease_token', 'call_id', 'name']);

// Raw PostgreSQL rows: the timestamptz comparisons below need Date objects, so these rows skip the old-SQLite shape.
const rawRows = async (query: Promise<readonly Record<string, unknown>[]>): Promise<Row[]> => (await query) as unknown as Row[];

const executorView = (row: Row): Json => ({
  id: String(row.id), label: String(row.label), harness: String(row.harness), state: String(row.state),
  cli_version: row.cli_version === null || row.cli_version === undefined ? null : String(row.cli_version),
  protocol_version: Number(row.protocol_version), connection_epoch: Number(row.connection_epoch),
  last_seen_at: row.last_seen_at ?? null, created_at: row.created_at ?? null,
});

const offlineBefore = () => new Date(Date.now() - offlineMs);
const leaseUntil = () => new Date(Date.now() + leaseMs);
const dateMs = (value: unknown): number => value instanceof Date ? value.getTime() : 0;

export class PersonalExecutorService {
  private readonly pairingWindow = new Map<string, number[]>();
  /** Devices waiting in a long poll, woken by an enqueue so a claim answers at once. */
  private readonly waiters = new Map<string, Set<() => void>>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(readonly store: Store, private readonly agent: ManagementAgent) {
    // The routing hook ManagementAgent.send consults for web console turns; a returned result keeps the turn here.
    agent.personalTurn = (actor, conversation, id, input) => this.enqueue(actor, conversation, id, input);
    this.timer = setInterval(() => { void this.sweep().catch(() => {}); }, 5_000);
    this.timer.unref();
  }

  stop(): void { if (this.timer) { clearInterval(this.timer); this.timer = undefined; } }

  // ---- Console API (cookie + CSRF: the owner's own devices and routing preference) -----------------------------

  /** The owner's routing preference and devices, for the console page. */
  async overview(actor: ActorContext): Promise<Json> {
    const devices = await rawRows(this.store.pg.sql`SELECT * FROM personal_executors WHERE principal_id=${actor.principal_id} ORDER BY created_at`);
    return { preference: await this.preference(actor.principal_id), devices: devices.map(executorView) };
  }

  private async preference(principal: string): Promise<Json> {
    const [row] = await rawRows(this.store.pg.sql`SELECT * FROM personal_assistant_preferences WHERE principal_id=${principal}`);
    if (!row) return { mode: 'platform_pi', executor_id: null, revision: 1 };
    return { mode: String(row.mode), executor_id: row.executor_id === null || row.executor_id === undefined ? null : String(row.executor_id), revision: Number(row.revision) };
  }

  /**
   * Saves the web console routing preference. `revision` is the optimistic-concurrency counter the console sends back;
   * a stale one is a 409, so two tabs never silently overwrite each other's choice. Personal mode requires an active
   * device of the owner's own.
   */
  async savePreference(actor: ActorContext, input: Json): Promise<Json> {
    fields(input, ['mode', 'executor_id', 'revision']);
    const mode = input.mode === 'platform_pi' || input.mode === 'personal_executor' ? String(input.mode) : fail(400, 'invalid_executor_mode');
    const executorId = input.executor_id === undefined || input.executor_id === null ? null : String(input.executor_id);
    const revision = typeof input.revision === 'number' && Number.isSafeInteger(input.revision) && input.revision >= 1
      ? input.revision : fail(400, 'invalid_executor_revision');
    await this.store.pg.transaction(async sql => {
      const [current] = await rawRows(sql`SELECT revision FROM personal_assistant_preferences WHERE principal_id=${actor.principal_id} FOR UPDATE`);
      if (current ? Number(current.revision) !== revision : revision !== 1) fail(409, 'personal_preference_conflict');
      if (mode === 'personal_executor') {
        if (!executorId) fail(400, 'executor_required');
        const [device] = await rawRows(sql`SELECT id FROM personal_executors WHERE id=${executorId} AND principal_id=${actor.principal_id} AND state='active'`);
        if (!device) fail(404, 'personal_executor_not_found');
      }
      await sql`INSERT INTO personal_assistant_preferences(principal_id,mode,executor_id,revision,updated_at)
        VALUES(${actor.principal_id},${mode},${executorId},${revision + 1},now())
        ON CONFLICT (principal_id) DO UPDATE SET mode=excluded.mode,executor_id=excluded.executor_id,revision=excluded.revision,updated_at=excluded.updated_at`;
    });
    return { preference: await this.preference(actor.principal_id) };
  }

  /**
   * Creates a pending device and its one-time pairing code. The code is shown once in the console; only its
   * HMAC-SHA256, keyed by a per-row key sealed with the master key, is stored, so a database read cannot verify a
   * guess. The code expires in ten minutes; a sixth one inside a minute is refused.
   */
  async createDevice(actor: ActorContext, input: Json): Promise<Json> {
    fields(input, ['label', 'harness']);
    const label = text(input.label, 120).trim();
    if (!label) fail(400, 'invalid_executor_label');
    if (input.harness !== 'codex' && input.harness !== 'claude_code') fail(400, 'invalid_executor_harness');
    const now = Date.now(), recent = (this.pairingWindow.get(actor.principal_id) ?? []).filter(time => now - time < 60_000);
    recent.push(now); this.pairingWindow.set(actor.principal_id, recent);
    if (recent.length > pairingRate) fail(429, 'pairing_rate_limited');
    const id = randomId(), token = randomBytes(16).toString('hex');
    const key = randomBytes(32), hash = createHmac('sha256', key).update(token).digest('hex');
    const sealedKey = this.store.secrets.seal({ key: key.toString('hex') }, 'personal-executor:' + id);
    await this.store.pg.sql`INSERT INTO personal_executors(id,principal_id,label,harness,state,pairing_hash,pairing_key,pairing_expires_at,connection_epoch,created_at)
      VALUES(${id},${actor.principal_id},${label},${String(input.harness)},'pending',${hash},${sealedKey},${new Date(now + pairingTtlMs)},0,now())`;
    this.store.audit(actor.principal_id, 'personal_executor.device.created', id);
    const [row] = await rawRows(this.store.pg.sql`SELECT * FROM personal_executors WHERE id=${id}`);
    return { device: executorView(row!), pairing_token: token, pairing_expires_at: new Date(now + pairingTtlMs).toISOString() };
  }

  /**
   * Revokes a device: its bearer token stops authenticating, its turns settle as unavailable, and a routing
   * preference that still points at it is reset to the platform assistant server-side — the console, another tab or
   * an API caller cannot leave the server bound to a revoked device (#56 review F9).
   */
  async revokeDevice(actor: ActorContext, id: string, input: Json): Promise<Json> {
    fields(input, ['confirm']);
    if (input.confirm !== true) fail(400, 'confirmation_required');
    const rows = await this.store.pg.sql`UPDATE personal_executors SET state='revoked',revoked_at=now(),token_hash=NULL WHERE id=${id} AND principal_id=${actor.principal_id} AND state<>'revoked' RETURNING id`;
    if (!rows.length) {
      const [row] = await rawRows(this.store.pg.sql`SELECT state FROM personal_executors WHERE id=${id} AND principal_id=${actor.principal_id}`);
      if (!row) fail(404, 'personal_executor_not_found');
      return { id, state: String(row!.state), preference: await this.preference(actor.principal_id) };
    }
    this.store.audit(actor.principal_id, 'personal_executor.device.revoked', id);
    await this.store.pg.sql`UPDATE personal_assistant_preferences SET mode='platform_pi',executor_id=NULL,revision=revision+1,updated_at=now()
      WHERE principal_id=${actor.principal_id} AND executor_id=${id} AND mode='personal_executor'`;
    await this.settleDeviceTurns(id, 'personal_executor_unavailable');
    return { id, state: 'revoked', preference: await this.preference(actor.principal_id) };
  }

  // ---- Device routes (bearer token only; no cookie, no session, no CSRF) --------------------------------------

  /**
   * Completes a pairing: the one-time code is consumed and the device bearer token is issued exactly once. A code
   * matches its row by comparing HMACs under each pending row's sealed key, so no code value ever hits an index and a
   * database read cannot test a guess.
   */
  async pair(body: Json): Promise<Json> {
    validate(pairSchema, body);
    const token = String(body.pairing_token);
    const pending = await rawRows(this.store.pg.sql`SELECT * FROM personal_executors WHERE state='pending' AND pairing_expires_at>now()`);
    const row = pending.find(device => {
      try {
        const sealed = this.store.secrets.open(String(device.pairing_key), 'personal-executor:' + device.id) as Json;
        const key = Buffer.from(String(sealed.key ?? ''), 'hex');
        return key.length === 32 && createHmac('sha256', key).update(token).digest('hex') === String(device.pairing_hash);
      } catch { return false; }
    });
    if (!row) fail(401, 'pairing_token_invalid');
    const bearer = randomBytes(32).toString('hex');
    const rows = await this.store.pg.transaction(async sql => await sql`UPDATE personal_executors SET state='active',token_hash=${digest(bearer)},pairing_hash=NULL,pairing_key=NULL,
      pairing_expires_at=NULL,harness=${String(body.harness)},cli_version=${body.cli_version === undefined ? null : String(body.cli_version)},connection_epoch=1,last_seen_at=now()
      WHERE id=${row!.id} AND state='pending' AND pairing_expires_at>now() RETURNING id`);
    // The code was consumed between the read and the claim; a retry of the same request answers unauthorized.
    if (!rows.length) fail(409, 'pairing_token_consumed');
    return { device_id: String(rows[0]!.id), token: bearer, token_type: 'Bearer', expires_at: null };
  }

  private async device(authorization: string): Promise<Row> {
    const token = /^Bearer ([^\s]{1,256})$/i.exec(authorization)?.[1];
    if (!token) return fail(401, 'executor_unauthorized');
    const [row] = await rawRows(this.store.pg.sql`SELECT * FROM personal_executors WHERE token_hash=${digest(token)} AND state='active'`);
    if (!row) return fail(401, 'executor_unauthorized');
    return row;
  }

  /**
   * Announces a device session. Each hello bumps the connection epoch; turns still queued or running under an older
   * epoch are fenced as failed, because the session that owned them is gone. The new epoch is returned and must
   * accompany every later request, so a stale process — the one the hello replaced — is refused with 409.
   */
  async hello(authorization: string, body: Json): Promise<Json> {
    validate(helloSchema, body);
    const row = await this.device(authorization);
    const rows = await this.store.pg.sql`UPDATE personal_executors SET connection_epoch=connection_epoch+1,last_seen_at=now(),
      cli_version=${body.cli_version === undefined ? row.cli_version ?? null : String(body.cli_version)}
      WHERE id=${row.id} AND state='active' RETURNING connection_epoch`;
    if (!rows.length) fail(401, 'executor_unauthorized');
    const epoch = Number(rows[0]!.connection_epoch);
    const fenced = await rawRows(this.store.pg.sql`UPDATE personal_executor_turns SET state='interrupted',finished_at=now(),lease_token_hash=NULL,lease_until=NULL
      WHERE executor_id=${row.id} AND state IN ('queued','running') AND connection_epoch<${epoch} RETURNING management_message_id`);
    for (const turn of fenced) await this.settleMessage(String(turn.management_message_id), 'personal_executor_reconnected');
    return { epoch, protocol_version: protocolVersion, tools: deviceToolNames };
  }

  /**
   * The device's long poll for a turn. One device runs one turn at a time: a claim exists only while the device has
   * none, and a message that arrives while one runs settles as failed with `executor_busy` instead of queueing behind
   * a turn another executor may pick up. The claim hands the turn's lease token, the message input and the epoch to
   * the device. A device that is already running a turn waits here exactly as an idle one does — answering `{turns: []}`
   * at once made a companion whose turn had not settled yet poll several hundred times a second (#56 review).
   */
  async poll(authorization: string, epochRaw: string | null, write: (value: Json) => Promise<void>): Promise<void> {
    const row = await this.device(authorization);
    const epoch = this.checkEpoch(row, epochRaw);
    // Every poll is liveness: an idle companion polls every 25s at most, so a connected device never crosses the
    // offline threshold while it waits (#56 review F1).
    await this.store.pg.sql`UPDATE personal_executors SET last_seen_at=now() WHERE id=${row.id}`;
    const deadline = Date.now() + pollTimeoutMs;
    for (;;) {
      const [busy] = await rawRows(this.store.pg.sql`SELECT 1 FROM personal_executor_turns WHERE executor_id=${row.id} AND state='running' LIMIT 1`);
      if (!busy) {
        const claimed = await this.claim(String(row.id), epoch);
        if (claimed.turn) { await write({ turn: claimed.turn }); return; }
        // The session that opened this poll was replaced (a re-hello) while it waited: refuse the whole poll so the
        // companion re-hellos instead of holding a claim window under a stale epoch (#56 review F6).
        if (claimed.epoch === null || claimed.state !== 'active' || claimed.epoch !== epoch) fail(409, 'executor_epoch_stale');
      } else {
        // Busy: the turn this device holds is still running. Keep it alive and wait for it to end (finishTurn and the
        // fences below wake this poll), so a companion between turns never spins on an instant empty answer.
        await this.store.pg.sql`UPDATE personal_executors SET last_seen_at=now() WHERE id=${row.id}`;
      }
      if (Date.now() >= deadline || this.store.isClosed) break;
      await this.waitForTurn(String(row.id), Math.min(deadline - Date.now(), 1000));
    }
    await write({ turns: [] });
  }

  /**
   * Claims the oldest queued turn for the caller's session. The claim transaction reads the device's live row, so a
   * poll opened before a re-hello cannot claim under the epoch the hello replaced: only turns queued for the current
   * session match, and a moved epoch answers the caller instead of silently missing (#56 review F6).
   */
  private async claim(deviceId: string, epoch: number): Promise<{ turn?: Json; epoch: number | null; state: string | null }> {
    const lease = randomBytes(24).toString('hex');
    const claimed = await this.store.pg.transaction(async sql => {
      const turns = await sql`UPDATE personal_executor_turns SET state='running',lease_token_hash=${digest(lease)},lease_until=${leaseUntil()},connection_epoch=${epoch}
        WHERE id=(SELECT t.id FROM personal_executor_turns t JOIN personal_executors e ON e.id=t.executor_id
          WHERE t.executor_id=${deviceId} AND t.state='queued' AND e.state='active' AND e.connection_epoch=${epoch} AND t.connection_epoch=${epoch}
          ORDER BY t.created_at LIMIT 1)
        AND state='queued' RETURNING id,management_message_id,conversation_id`;
      const [device] = await sql`SELECT connection_epoch,state FROM personal_executors WHERE id=${deviceId}`;
      if (turns.length) await sql`UPDATE personal_executors SET last_seen_at=now() WHERE id=${deviceId}`;
      return { turns: turns as unknown as Row[], epoch: device ? Number(device.connection_epoch) : null, state: device ? String((device as Row).state) : null };
    });
    if (!claimed.turns.length) return { turn: undefined, epoch: claimed.epoch, state: claimed.state };
    const turn = claimed.turns[0]!;
    const [message] = await rawRows(this.store.pg.sql`SELECT m.input,c.scope,c.deleted_at FROM management_messages m
      JOIN management_conversations c ON c.id=m.conversation_id WHERE m.id=${String(turn.management_message_id)}`);
    if (!message || message.deleted_at) {
      // The conversation went away while the turn waited: settle it and let the next poll answer empty.
      await this.store.pg.sql`UPDATE personal_executor_turns SET state='interrupted',finished_at=now() WHERE id=${String(turn.id)} AND state='running'`;
      return { turn: undefined, epoch: claimed.epoch, state: claimed.state };
    }
    const [device] = await rawRows(this.store.pg.sql`SELECT harness FROM personal_executors WHERE id=${deviceId}`);
    return {
      turn: {
        id: String(turn.id), message_id: String(turn.management_message_id), conversation_id: String(turn.conversation_id),
        conversation_scope: String(message.scope), input: JSON.parse(String(message.input)), harness: String(device!.harness),
        tools: deviceToolNames, lease_token: lease, lease_until: leaseUntil().toISOString(), epoch,
      },
      epoch: claimed.epoch, state: claimed.state,
    };
  }

  private waitForTurn(deviceId: string, ms: number): Promise<void> {
    return new Promise(resolve => {
      const wakes = this.waiters.get(deviceId) ?? new Set(); this.waiters.set(deviceId, wakes);
      const done = () => { clearTimeout(timer); wakes.delete(done); resolve(); };
      const timer = setTimeout(done, ms); timer.unref();
      wakes.add(done);
    });
  }

  private wake(deviceId: string): void { for (const done of this.waiters.get(deviceId) ?? []) done(); }

  private checkEpoch(device: Row, epochRaw: string | number | null): number {
    const epoch = typeof epochRaw === 'number' ? epochRaw : Number(epochRaw);
    if (!Number.isSafeInteger(epoch) || epoch < 1) fail(400, 'invalid_executor_epoch');
    if (epoch !== Number(device.connection_epoch)) fail(409, 'executor_epoch_stale');
    return epoch;
  }

  /** Renews the turn lease and the device's liveness; a CLI's long silent thinking keeps its turn alive. */
  async heartbeat(authorization: string, body: Json): Promise<Json> {
    fields(body, ['epoch', 'lease_token']);
    const device = await this.device(authorization);
    this.checkEpoch(device, body.epoch as number);
    const turn = await this.turnOf(device, '', String(body.lease_token ?? ''));
    // Liveness renews with the lease: a message that ended (stopped, deleted) fails the heartbeat with the same 409
    // the next event would answer, so the companion learns of the stop within one heartbeat and stops its CLI instead
    // of holding the turn to the timeout (#56 review F5).
    await this.ensureLiveTurn(turn);
    await this.store.pg.sql`UPDATE personal_executor_turns SET lease_until=${leaseUntil()} WHERE id=${turn.id}`;
    await this.store.pg.sql`UPDATE personal_executors SET last_seen_at=now() WHERE id=${device.id}`;
    return { lease_until: leaseUntil().toISOString() };
  }

  /** A turn whose message ended is interrupted here: the caller answers `executor_turn_not_active`. */
  private async ensureLiveTurn(turn: Row): Promise<void> {
    const [row] = await rawRows(this.store.pg.sql`SELECT state FROM management_messages WHERE id=${String(turn.management_message_id)}`);
    if (row && liveMessageStates.includes(String(row.state))) return;
    await this.store.pg.sql`UPDATE personal_executor_turns SET state='interrupted',finished_at=now(),lease_token_hash=NULL,lease_until=NULL WHERE id=${turn.id} AND state='running'`;
    fail(409, 'executor_turn_not_active');
  }

  /**
   * One turn event, in order. The sequence is taken atomically — one conditional `UPDATE ... WHERE state='running'
   * AND expected_event_seq=<seq>` — so two concurrent requests with the same seq (a timeout retry overlapping the
   * original) cannot both apply (#56 review F7). A retry of the last accepted event (same payload digest) is an
   * idempotent ack, anything else is a 409 that fences the device. Every accepted write renews the lease, and the
   * text a device sends is redacted before it becomes a management event.
   */
  async event(authorization: string, turnId: string, body: Json): Promise<Json> {
    validate(eventSchema, body);
    const device = await this.device(authorization);
    this.checkEpoch(device, body.epoch as number);
    const turn = await this.turnOf(device, turnId, String(body.lease_token ?? ''));
    const seq = body.seq as number;
    // A message that ended (stopped, deleted, restart-interrupted) takes its turn with it; the device learns from the 409.
    await this.ensureLiveTurn(turn);
    const advanced = await this.store.pg.sql`UPDATE personal_executor_turns SET expected_event_seq=expected_event_seq+1,
      last_event_digest=${digest(JSON.stringify(body))},lease_until=${leaseUntil()}
      WHERE id=${turn.id} AND state='running' AND expected_event_seq=${seq} RETURNING id`;
    if (!advanced.length) {
      const [fresh] = await rawRows(this.store.pg.sql`SELECT state,expected_event_seq,last_event_digest FROM personal_executor_turns WHERE id=${turn.id}`);
      // The retry of an accepted event: same seq (now expected-1) and the same payload digest — the idempotent ack.
      if (fresh && String(fresh.state) === 'running' && Number(fresh.expected_event_seq) === seq + 1
        && String(fresh.last_event_digest) === digest(JSON.stringify(body))) return { expected_seq: seq + 1, acked: seq };
      if (fresh && String(fresh.state) !== 'running') return fail(409, 'executor_turn_not_active');
      // A rejected event never advanced the counter, so every later event of this turn conflicts too. The seq the server
      // still expects travels with the 409: the device settles the turn with it instead of retrying a stream that can
      // never be accepted (#56 review).
      fail(409, 'executor_event_sequence_conflict', undefined, { expected_seq: fresh ? Number(fresh.expected_event_seq) : null });
    }
    await this.store.pg.sql`UPDATE personal_executors SET last_seen_at=now() WHERE id=${device.id}`;
    await this.applyEvent(device, turn, body);
    return { expected_seq: seq + 1 };
  }

  private async applyEvent(device: Row, turn: Row, body: Json): Promise<void> {
    const message = String(turn.management_message_id), type = String(body.type), redactor = configuredRedactor(this.store);
    if (type === 'started') {
      // Only a live message moves to running: a stop that landed between the liveness check above and this write is
      // never overwritten back (#56 review F7).
      if (!await setMessageState(this.store, message, 'running', liveMessageStates)) {
        await this.store.pg.sql`UPDATE personal_executor_turns SET state='interrupted',finished_at=now(),lease_token_hash=NULL,lease_until=NULL WHERE id=${turn.id} AND state='running'`;
        return fail(409, 'executor_turn_not_active');
      }
      this.agent.event(message, 'running', {});
      return;
    }
    if (type === 'text') { this.agent.event(message, 'text', { delta: redactor.text(String(body.delta ?? '')), provisional: true }); return; }
    if (type === 'message') {
      const sequence = Number((await this.store.pg.sql`SELECT count(*)::int n FROM management_events WHERE message_id=${message} AND type='message'`)[0]!.n) + 1;
      this.agent.event(message, 'message', { text: redactor.text(String(body.text ?? '')), sequence });
      return;
    }
    if (type === 'tool_progress') { this.agent.event(message, 'progress', { notice: redactor.text(String(body.notice ?? '')) }); return; }
    if (type === 'answer') {
      // One part of a final answer that does not fit a single event. The parts are kept out of the visible stream and
      // assembled into the reply when `completed` arrives without text, so the console shows one whole answer.
      this.agent.event(message, 'personal_answer', { text: redactor.text(String(body.text ?? '')) });
      return;
    }
    if (type === 'completed') {
      // An answer that arrived in `answer` parts completes without text; the reply is then what those parts say.
      const text = typeof body.text === 'string' && body.text ? String(body.text) : await this.answerParts(message);
      this.agent.event(message, 'reply', { text: redactor.text(text), authority: 'personal executor' });
      await this.finishTurn(turn, 'completed', ['done', { state: 'completed' }]);
      return;
    }
    if (type === 'failed') {
      const code = deviceFailureCodes.includes(String(body.code)) ? String(body.code) : 'device_error';
      await this.finishTurn(turn, 'failed', ['error', { error: code, ...(body.reason ? { notice: redactor.text(String(body.reason)).slice(0, 400) } : {}) }]);
      return;
    }
    await this.finishTurn(turn, 'failed', ['error', { error: 'personal_executor_interrupted', ...(body.reason ? { notice: redactor.text(String(body.reason)).slice(0, 400) } : {}) }]);
  }

  /**
   * The final answer a device delivered in `answer` parts, in the order it sent them. The parts are ordinary management
   * events of this message, so they are read back after the writes asked for so far have landed.
   */
  private async answerParts(message: string): Promise<string> {
    await this.agent.written(message);
    const rows = await rawRows(this.store.pg.sql`SELECT data FROM management_events WHERE message_id=${message} AND type='personal_answer' ORDER BY sequence`);
    return rows.map(row => {
      try { return String((JSON.parse(String(row.data)) as Json).text ?? ''); } catch { return ''; }
    }).join('');
  }

  private async finishTurn(turn: Row, state: string, event: [string, unknown]): Promise<void> {
    await this.store.pg.sql`UPDATE personal_executor_turns SET state=${state},finished_at=now(),lease_token_hash=NULL,lease_until=NULL WHERE id=${turn.id} AND state='running'`;
    await this.agent.finishExternal(String(turn.management_message_id), state, event, liveMessageStates);
    // A poll waiting for this device's turn to end (the busy case) answers at once instead of at its deadline.
    this.wake(String(turn.executor_id));
  }

  /** The turn a device request addresses: of that device, running, with a valid lease held by that lease token. */
  private async turnOf(device: Row, turnId: string, leaseToken: string): Promise<Row> {
    const sql = this.store.pg.sql;
    const [turn] = await rawRows(sql`SELECT * FROM personal_executor_turns WHERE executor_id=${device.id}
      ${turnId ? sql`AND id=${turnId} ` : sql``}AND state='running' ORDER BY created_at DESC LIMIT 1`);
    if (!turn) return fail(404, 'executor_turn_not_found');
    if (!turn.lease_token_hash || String(turn.lease_token_hash) !== digest(leaseToken)) fail(409, 'executor_lease_lost');
    if (dateMs(turn.lease_until) <= Date.now()) fail(409, 'executor_lease_lost');
    return turn;
  }

  /**
   * A tool the device asked the platform to execute. The device never executes platform tools itself: this process
   * runs the request with the turn's authorization snapshot (the revision the message was sent under) and returns the
   * receipt, idempotent by call id. An authorization that changed since the send is refused, so a revoked or narrowed
   * grant cannot keep driving a device turn's tools.
   */
  async tool(authorization: string, turnId: string, body: Json): Promise<Json> {
    validate(toolSchema, body);
    const device = await this.device(authorization);
    this.checkEpoch(device, body.epoch as number);
    const turn = await this.turnOf(device, turnId, String(body.lease_token ?? ''));
    const name = String(body.name), callId = String(body.call_id), message = String(turn.management_message_id);
    const [receipt] = await rawRows(this.store.pg.sql`SELECT * FROM personal_executor_tool_calls WHERE turn_id=${String(turn.id)} AND call_id=${callId}`);
    // The stored answer carries the tool name with it, so a replay answers exactly what the first call answered.
    if (receipt) return { call_id: callId, ...JSON.parse(String(receipt.receipt_json ?? 'null')) as Json };
    const [row] = await rawRows(this.store.pg.sql`SELECT m.source_message,m.state,c.scope,c.tenant_id FROM management_messages m
      JOIN management_conversations c ON c.id=m.conversation_id WHERE m.id=${message}`);
    if (!row || !liveMessageStates.includes(String(row.state))) return fail(409, 'executor_turn_not_active');
    const projectId = String(row.scope).startsWith('project:') ? String(row.scope).slice('project:'.length) : undefined;
    const actor = resolvePrincipalActor(this.store, String(turn.principal_id), row.tenant_id === null || row.tenant_id === undefined ? null : String(row.tenant_id), projectId, 'web');
    if (actor.authorization_revision !== Number(turn.authorization_revision)) fail(409, 'personal_authorization_changed');
    const args = (body.arguments ?? {}) as Json;
    const permissions = JSON.parse(String(serviceRole(this.store, managementAssistant)!.permissions));
    const result = await this.store.withoutAuthorizationGuard(async () => {
      if (name === 'management_query') {
        if (!permitsManagement(permissions, String(args?.operation))) fail(403, 'operation_not_allowed');
        return await this.agent.service.query(actor, args);
      }
      validate(managementTools[1]!.function.parameters as unknown as Json, args);
      if (!permitsManagement(permissions, String(args.operation), true)) fail(403, 'operation_not_allowed');
      const command = { ...args, idempotency_key: digest(String(turn.conversation_id) + ':' + String(row.source_message) + ':' + callId),
        source_conversation: 'console:conversation:' + String(turn.conversation_id), source_message: String(row.source_message) };
      return await this.agent.service.submit(actor, command);
    });
    // The receipt is bounded and redacted like an in-process turn's tool result before it reaches the event stream.
    const redactor = configuredRedactor(this.store);
    const receiptResult = this.boundReceipt(redactor.clean(result ?? null));
    this.agent.event(message, 'tool_call', { name, call_id: callId, arguments: args });
    this.agent.event(message, 'tool_result', { name, call_id: callId, result: receiptResult });
    const failed = !!receiptResult && typeof receiptResult === 'object' && 'error' in receiptResult;
    await this.store.pg.sql`INSERT INTO personal_executor_tool_calls(turn_id,call_id,args_digest,state,receipt_json)
      VALUES(${String(turn.id)},${callId},${digest(JSON.stringify(args))},${failed ? 'failed' : 'succeeded'},${JSON.stringify({ name, receipt: receiptResult })})
      ON CONFLICT (turn_id,call_id) DO NOTHING`;
    return { call_id: callId, name, receipt: receiptResult };
  }

  /** Keeps a device receipt inside the tool-result budget so one query cannot flood the event stream. */
  private boundReceipt(value: unknown): Json {
    const text = JSON.stringify(value ?? null);
    if (Buffer.byteLength(text) <= 32 * 1024) return (value ?? null) as Json;
    return { truncated: true, head: text.slice(0, 16 * 1024), notice: 'The device receipt exceeded its size budget.' };
  }

  // ---- Turn routing (the ManagementAgent.send hook) -----------------------------------------------------------

  /**
   * A web console message whose owner routed their assistant to a personal executor: the turn is queued for the
   * device and never started on platform Pi. The message settles as failed with an explicit code when the device is
   * revoked (`personal_executor_unavailable`), offline (`personal_executor_offline`), already running a turn
   * (`executor_busy`) or when the message carries console attachments (`personal_executor_attachments_unsupported`),
   * so the console says what to fix instead of answering from another engine.
   */
  private async enqueue(actor: ActorContext, conversation: string, id: string, input: Json): Promise<Json | undefined> {
    const [preference] = await rawRows(this.store.pg.sql`SELECT * FROM personal_assistant_preferences WHERE principal_id=${actor.principal_id} AND mode='personal_executor'`);
    if (!preference || !preference.executor_id) return undefined;
    // v1 turns are text-only: the device answers the message's words and nothing else. A message that binds attachments
    // would reach the CLI as its text alone and be answered as if the attachments had been seen, so it is refused here,
    // before it is queued, with a code the console can explain (#56 review).
    if (Array.isArray(input.attachments) && input.attachments.length) {
      await this.failMessage(id, 'personal_executor_attachments_unsupported');
      return { id, state: 'failed' };
    }
    const [device] = await rawRows(this.store.pg.sql`SELECT * FROM personal_executors WHERE id=${String(preference.executor_id)} AND principal_id=${actor.principal_id}`);
    if (!device || String(device.state) !== 'active') {
      await this.failMessage(id, 'personal_executor_unavailable');
      return { id, state: 'failed' };
    }
    if (Date.now() - dateMs(device.last_seen_at) > offlineMs) {
      await this.failMessage(id, 'personal_executor_offline');
      return { id, state: 'failed' };
    }
    const [busy] = await rawRows(this.store.pg.sql`SELECT 1 FROM personal_executor_turns WHERE executor_id=${device.id} AND state='running' LIMIT 1`);
    if (busy) {
      await this.failMessage(id, 'executor_busy');
      return { id, state: 'failed' };
    }
    const [row] = await rawRows(this.store.pg.sql`SELECT lifecycle_revision FROM management_conversations WHERE id=${conversation} AND deleted_at IS NULL`);
    if (!row) return undefined; // The conversation went away under the send: its own path settles the message.
    const turnId = randomId();
    // The turn is born under the device's live epoch (read inside the insert) and only while the device is still
    // active: a re-hello or a revocation that lands mid-send cannot leave a queued turn under a dead session.
    const inserted = await this.store.pg.sql`INSERT INTO personal_executor_turns(id,management_message_id,executor_id,principal_id,conversation_id,lifecycle_revision,
      authorization_revision,connection_epoch,state,expected_event_seq,created_at)
      SELECT ${turnId},${id},${device.id},${actor.principal_id},${conversation},${Number(row.lifecycle_revision)},${actor.authorization_revision},e.connection_epoch,'queued',1,now()
      FROM personal_executors e WHERE e.id=${device.id} AND e.state='active'
      ON CONFLICT (management_message_id) DO NOTHING RETURNING id`;
    if (!inserted.length) {
      // A replayed send keeps its turn; a device that vanished under the send fails closed instead of falling back to Pi.
      const [existing] = await rawRows(this.store.pg.sql`SELECT 1 FROM personal_executor_turns WHERE management_message_id=${id}`);
      if (existing) return undefined;
      await this.failMessage(id, 'personal_executor_unavailable');
      return { id, state: 'failed' };
    }
    await setMessageState(this.store, id, 'queued', ['pending']);
    this.wake(String(device.id));
    return { id, state: 'queued' };
  }

  private async failMessage(id: string, code: string): Promise<void> {
    await this.agent.finishExternal(id, 'failed', ['error', { error: code }], ['pending']);
  }

  /** Ends a turn that no device session can finish, and settles its message as failed with the explicit code. */
  private async settleMessage(message: string, code: string): Promise<void> {
    const ended = await rawRows(this.store.pg.sql`UPDATE personal_executor_turns SET state='interrupted',finished_at=now(),lease_token_hash=NULL,lease_until=NULL
      WHERE management_message_id=${message} AND state IN ('queued','running') RETURNING executor_id`);
    await this.agent.finishExternal(message, 'failed', ['error', { error: code }], liveMessageStates);
    for (const turn of ended) this.wake(String(turn.executor_id));
  }

  private async settleDeviceTurns(executorId: string, code: string): Promise<void> {
    const turns = await rawRows(this.store.pg.sql`SELECT management_message_id FROM personal_executor_turns WHERE executor_id=${executorId} AND state IN ('queued','running') LIMIT 50`);
    for (const turn of turns) await this.settleMessage(String(turn.management_message_id), code);
  }

  // ---- Fencing sweeper -----------------------------------------------------------------------------------------

  /** Settles turns whose device went silent: queued turns of offline devices fail; running turns past their lease are fenced. */
  async sweep(): Promise<void> {
    if (this.store.isClosed) return;
    const offline = await rawRows(this.store.pg.sql`SELECT t.management_message_id FROM personal_executor_turns t
      JOIN personal_executors e ON e.id=t.executor_id
      WHERE t.state='queued' AND (e.state<>'active' OR e.last_seen_at IS NULL OR e.last_seen_at<${offlineBefore()}) LIMIT 50`);
    for (const turn of offline) await this.settleMessage(String(turn.management_message_id), 'personal_executor_offline');
    const expired = await rawRows(this.store.pg.sql`SELECT management_message_id FROM personal_executor_turns
      WHERE state='running' AND lease_until IS NOT NULL AND lease_until<now() LIMIT 50`);
    for (const turn of expired) await this.settleMessage(String(turn.management_message_id), 'personal_executor_lease_lost');
  }

  /** The console attachment bytes for a turn the device holds: the resource must belong to the turn's owner. */
  async attachment(authorization: string, turnId: string, resourceId: string, epochRaw: string | null): Promise<{ data: Buffer; mime: string; name: string; inline: boolean }> {
    const device = await this.device(authorization);
    this.checkEpoch(device, epochRaw);
    const [turn] = await rawRows(this.store.pg.sql`SELECT * FROM personal_executor_turns WHERE id=${turnId} AND executor_id=${device.id}`);
    if (!turn) fail(404, 'executor_turn_not_found');
    return await readResourceBytes(this.store, String(turn!.principal_id), resourceId);
  }
}
