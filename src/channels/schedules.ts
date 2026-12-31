import { engineInstance, orphanedOwners } from '../tasks/repo/claims.js';
import { safeShutdown } from '../maintenance/safe-shutdown.js';
import type { Store, Row } from '../storage/database.js';
import { fail, fields, HttpError, randomId, text, type Json } from '../core/security.js';
import { configuredRedactor } from '../core/redaction.js';
import { SingleFlightRunner } from '../core/single-flight.js';
import { unexpectedErrorSummary } from '../harness/service-progress.js';
import { TaskError } from '../agent/common.js';
import { assertCurrent, authorize, restrictActor, revision, type ActorContext } from '../identity/authorization.js';
import { localParts, nextTime, parseCron, parseOneShotTime, previewTimes } from '../schedules/time.js';
import type { ChannelService } from './service.js';
import type { StagedFeishuCard } from './cards.js';
import { chatProfiles } from './profiles.js';
import { lastEvent, readMessage } from '../management/repo.js';
import { channelAll, channelGet, channelRun, channelTransaction, notifyChannelWork } from './repo.js';
import type { TurnScheduleItem } from './turn-messages.js';

// Prompt-driven timers mounted on a Feishu chat (#330). A private chat's timer runs its owner's management assistant; a bound
// group's timer runs the group's service role. The prompt is only the task: tools, projects and permissions stay the chat's own
// and are rechecked when the timer fires, before every tool call and before the reply is sent. Model usage and budget belong to
// that service role, as for any message in the chat.

const minute = 60000;
/** A timer whose occurrence is older than this when the worker sees it (the process was down) skips it instead of running late. */
const grace = 10 * minute;
const code = (error: unknown) => error instanceof HttpError || error instanceof TaskError ? error.code : 'channel_schedule_failed';
/** A passing fault: the authority check changed between two reads, transport, or a configuration still settling. The timer keeps
 * running and retries; `waiting_configuration` is shared by both a model whose key is being replaced and a role whose grant was
 * really revoked, so a code naming a withdrawal stays terminal below. */
export const transient = (error: unknown): boolean =>
  error instanceof HttpError && (/authority_changed$/.test(error.code) || [408, 425, 429].includes(error.status) || error.status >= 500)
  || error instanceof TaskError && !/revoked|forbidden/.test(error.code) && (error.state === 'waiting_configuration' || error.state === 'retry_wait');
/** A withdrawn authority or unusable configuration a person must repair: only this pauses the timer, with the reason recorded. */
export const withdrawn = (error: unknown): boolean =>
  !transient(error) && (error instanceof HttpError && error.status === 403 || error instanceof TaskError && error.state === 'waiting_configuration');

/**
 * The timers of the current conversation, for its assistant (#851): the management assistant in a private chat, or any
 * bound group's assistant. Results carry next_at and the next times (future), in epoch ms.
 */
export const conversationScheduleName = 'conversation_schedules';
export const conversationScheduleTool = { type: 'function', function: { name: conversationScheduleName,
  description: 'Timers of this conversation. Each timer runs its prompt here as a turn of this assistant at its times without mid-turn progress narration (in a group chat, concurrent or overlapping timers may share an active turn and send separate completed result messages as needed; in a private chat, each timer posts a single complete final result); a run with nothing to report may stay silent. '
    + 'action list: the timers (including completed one-shot timers). '
    + 'create {name, prompt, and exactly one of: run_at (one-shot future timestamp: ISO 8601 with offset/Z, local "YYYY-MM-DDTHH:MM[:SS]" in timezone, or epoch ms), cron (5 fields, in timezone), or interval_minutes (at least 5); timezone (IANA, default Asia/Shanghai)}. '
    + 'For a one-time check, reminder or follow-up, always use run_at directly—it runs once and marks itself completed automatically; never simulate a one-shot timer with a yearly cron expression or manual self-deletion. '
    + 'update {id, and only what changes; passing a new run_at/cron/interval_minutes switches the schedule type and reactivates a completed one-shot timer}; pause, resume or delete {id}. '
    + 'Editing, pausing or deleting a timer only affects future triggers and never cancels an already-running turn. Write the prompt as the complete task to do at each run, including when to stay silent. '
    + 'After creating or changing a timer, tell the person its next run time in the timer\'s timezone (next_at, run_at and future are epoch milliseconds; never show raw numbers).',
  parameters: { type: 'object', properties: {
    action: { type: 'string', enum: ['list', 'create', 'update', 'pause', 'resume', 'delete'] }, id: { type: 'string' },
    name: { type: 'string', maxLength: 100 }, prompt: { type: 'string', maxLength: 8000 }, timezone: { type: 'string', maxLength: 64 },
    run_at: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'integer', minimum: 1 }] },
    cron: { type: 'string', maxLength: 120 }, interval_minutes: { type: 'integer', minimum: 5, maximum: 44640 } }, required: ['action'], additionalProperties: false } } };

/**
 * The timers of bound groups, for the management assistant (#1362): what the console's group timer API does, for the current
 * person and with its checks. A project scheduled task never posts to Feishu, so this is how a scheduled message reaches a group.
 */
export const groupScheduleName = 'group_schedules';
export const groupScheduleTool = { type: 'function', function: { name: groupScheduleName,
  description: 'Timers of the bound Feishu groups the current person may manage, the same timers as on the console\'s group page. Each timer runs its prompt as a new turn of that group\'s own assistant, '
    + 'with the group\'s projects and permissions, and posts the answer in the group; a run with nothing to report may stay silent. This is how to post into a group on a schedule: '
    + 'project scheduled tasks (schedule.register) never post to Feishu. A private chat\'s own timers are conversation_schedules, not this tool. '
    + 'action groups: the groups you may manage (group_id, name, chat_id; name is the group\'s Feishu name, null when not known yet, then say so instead of guessing). '
    + 'list {group_id}: its timers (including completed one-shot timers). '
    + 'create {group_id, name, prompt, and exactly one of: run_at (one-shot future timestamp: ISO 8601 with offset/Z, local "YYYY-MM-DDTHH:MM[:SS]" in timezone, or epoch ms), cron (5 fields, in timezone), or interval_minutes (at least 5); timezone (IANA, default Asia/Shanghai)}. '
    + 'For a one-time check, reminder or follow-up in a group, always use run_at directly—it runs once and marks itself completed automatically; never fake a one-shot timer with a yearly cron expression or manual self-deletion. '
    + 'update {id, and only what changes; passing a new run_at/cron/interval_minutes switches the schedule type and reactivates a completed one-shot timer}; pause, resume or delete {id}. '
    + 'Write the prompt as the task the group\'s assistant does at each run, including when to stay silent. '
    + 'After creating or changing a timer, tell the person its group and next run time as a date and time in the timer\'s time zone (next_at, run_at and future are epoch milliseconds; never show the raw number).',
  parameters: { type: 'object', properties: {
    action: { type: 'string', enum: ['groups', 'list', 'create', 'update', 'pause', 'resume', 'delete'] }, group_id: { type: 'string', maxLength: 64 }, id: { type: 'string', maxLength: 64 },
    name: { type: 'string', maxLength: 100 }, prompt: { type: 'string', maxLength: 8000 }, timezone: { type: 'string', maxLength: 64 },
    run_at: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'integer', minimum: 1 }] },
    cron: { type: 'string', maxLength: 120 }, interval_minutes: { type: 'integer', minimum: 5, maximum: 44640 } }, required: ['action'], additionalProperties: false } } };

interface Timing { timezone: string; cron?: string; interval_ms?: number; run_at?: number; start_at: number }
const timing = (row: Row): Timing => ({
  timezone: row.timezone, start_at: row.start_at,
  ...(row.cron ? { cron: row.cron } : row.run_at != null ? { run_at: Number(row.run_at) } : { interval_ms: Number(row.interval_ms) }),
});

type TimerLanguage = 'zh-CN' | 'en';

export class ChannelSchedules {
  private readonly running = new Map<string, Promise<void>>();
  private readonly tickRunner: SingleFlightRunner;
  private stopped = false;
  constructor(readonly store: Store, readonly host: ChannelService, readonly clock = () => Date.now()) {
    this.tickRunner = new SingleFlightRunner(() => this.runTick(), {
      isStopped: () => this.stopped,
    });
  }
  /** At start: a restarted process cannot resume a primary model turn, so orphaned primary runs are recorded as interrupted
   * and never replayed. Claimed runs waiting in pending_dispatch (including merged runs released from interrupted turns)
   * remain recoverable for tick() within their grace window. */
  async recover(): Promise<void> {
    const claims = await this.store.pg.sql`SELECT DISTINCT engine_owner FROM channel_schedule_runs
      WHERE state='running' AND pending_dispatch=0 AND engine_owner IS NOT NULL`;
    const dead = await orphanedOwners(this.store, claims.map(row => String(row.engine_owner)));
    const now = this.clock();
    await this.store.pg.sql`WITH interrupted AS (
        UPDATE channel_schedule_runs r SET state='failed',error='channel_schedule_interrupted',updated_at=${now}
        WHERE r.state='running'
          AND r.pending_dispatch=0
          AND (r.engine_owner IS NULL OR r.engine_owner=ANY(${dead}::text[]))
          AND NOT EXISTS (
            SELECT 1 FROM channel_turn_schedule_inputs i
            WHERE i.run_id=r.id AND i.state IN ('pending','injected')
          )
        RETURNING r.schedule_id,r.schedule_revision,r.trigger
      )
      UPDATE channel_schedules s
      SET state='paused',reason='channel_schedule_interrupted',next_at=NULL,revision=revision+1,updated_at=${now}
      FROM interrupted i
      WHERE s.id=i.schedule_id AND i.trigger='timer' AND s.state='active' AND s.revision=i.schedule_revision AND s.run_at IS NOT NULL AND s.next_at IS NULL`;
  }
  close(): void { this.stopped = true; this.tickRunner.stop(); }
  async drain(): Promise<void> { await this.tickRunner.drain(); await Promise.allSettled([...this.running.values()]); }

  // --- Authority -------------------------------------------------------------------------------------------------------
  /** A private chat's owner whose Feishu binding for this chat's app is still active. */
  async owner(chat: Row, principal: string): Promise<Row> {
    const owner = (await channelGet(this.store, 'SELECT * FROM channel_personal_owners WHERE chat_id=? AND principal_id=?', chat.id, principal));
    if (!owner) return fail(403, 'channel_schedule_forbidden');
    this.host.employees.feishuIdentity(chat, principal, { actor: owner.actor_id, tenant: owner.actor_tenant });
    if (!revision(this.store, principal)) fail(403, 'principal_inactive');
    return owner;
  }
  /** Who may change a chat's timers: a private chat's bound owner; for a group, whoever may manage its assistant binding. */
  private async manage(actor: ActorContext, chat: Row): Promise<void> {
    assertCurrent(actor);
    if (chat.chat_type === 'p2p') { await this.owner(chat, actor.principal_id); return; }
    const binding = await this.host.serviceBindings.canView(actor, chat.id);
    if (!binding?.enabled) fail(403, 'channel_schedule_forbidden');
    await this.host.serviceBindings.assertUsable(binding!);
  }
  private platform(actor: ActorContext): boolean {
    try { authorize(actor, 'platform.manage'); return true; } catch (error) { if (!(error instanceof HttpError)) throw error; return false; }
  }
  /** Readers: the chat's managers, and platform managers for diagnosis (who may also pause a timer). */
  private async readable(actor: ActorContext, chat: Row): Promise<boolean> {
    try { await this.manage(actor, chat); return true; } catch (error) { if (!(error instanceof HttpError) || !this.platform(actor)) throw error; return false; }
  }
  /** Whether the actor may inspect this chat's timers in the conversation console. */
  async canView(actor: ActorContext, chat: Row): Promise<boolean> {
    try { await this.readable(actor, chat); return true; } catch (error) { if (error instanceof HttpError) return false; throw error; }
  }
  /** Whether the actor may create or edit this chat's timers. */
  async canManage(actor: ActorContext, chat: Row): Promise<boolean> {
    try { await this.manage(actor, chat); return true; } catch (error) { if (error instanceof HttpError) return false; throw error; }
  }
  private async schedule(id: string): Promise<Row> {
    const row = (await channelGet(this.store, "SELECT * FROM channel_schedules WHERE id=? AND state<>'deleted'", id));
    if (!row) return fail(404, 'channel_schedule_not_found');
    return row;
  }

  // --- Configuration ---------------------------------------------------------------------------------------------------
  private spec(input: Json): { name: string; prompt: string; timezone: string; cron: string | null; interval_ms: number | null; run_at: number | null } {
    const name = text(input.name, 100), prompt = text(input.prompt, 8000), timezone = text(input.timezone, 64), now = this.clock();
    localParts(now, timezone);
    const cron = input.cron === undefined || input.cron === null || input.cron === '' ? null : text(input.cron, 120);
    const minutes = input.interval_minutes === undefined || input.interval_minutes === null || input.interval_minutes === '' ? null : Number(input.interval_minutes);
    const rawRunAt = input.run_at === undefined || input.run_at === null || input.run_at === '' ? null : input.run_at;
    const specified = Number(cron !== null) + Number(minutes !== null) + Number(rawRunAt !== null);
    if (specified !== 1) fail(400, 'channel_schedule_recurrence_required');
    if (cron !== null) parseCron(cron);
    // At least five minutes apart: every run is a billable model conversation.
    if (minutes !== null && (!Number.isSafeInteger(minutes) || minutes < 5 || minutes > 31 * 24 * 60)) fail(400, 'channel_schedule_interval_invalid');
    const runAt = rawRunAt === null ? null : parseOneShotTime(rawRunAt, timezone, now);
    return { name, prompt, timezone, cron, interval_ms: minutes === null ? null : minutes * minute, run_at: runAt };
  }
  private next(row: Row, after: number): number | null {
    if (row.run_at != null) {
      const at = Number(row.run_at);
      return at > after ? at : null;
    }
    return nextTime(timing(row), after);
  }
  private prompt(row: Row): string { return String((this.store.secrets.open(row.prompt, 'channel-schedule:' + row.id) as Json).prompt); }
  async view(row: Row, manageable = true): Promise<Json> { return (await this.views([row], manageable))[0]!; }
  /** Views of several timers, with the last five runs of each read in one query. */
  private async views(rows: Row[], manageable = true): Promise<Json[]> {
    const recent = new Map<string, Row[]>();
    if (rows.length) for (const run of await channelAll(this.store, `SELECT * FROM (SELECT r.*,row_number() OVER (PARTITION BY schedule_id ORDER BY created_at DESC,seq DESC) AS n
      FROM channel_schedule_runs r WHERE schedule_id=ANY(?::text[])) ranked WHERE n<=5 ORDER BY schedule_id,n`, rows.map(row => String(row.id))))
      recent.set(String(run.schedule_id), [...recent.get(String(run.schedule_id)) ?? [], run]);
    return rows.map(row => this.render(row, recent.get(String(row.id)) ?? [], manageable));
  }
  private render(row: Row, runs: Row[], manageable: boolean): Json {
    const runAt = row.run_at == null ? null : Number(row.run_at);
    return { id: row.id, chat_id: row.chat_id, kind: row.kind, name: row.name, prompt: this.prompt(row), timezone: row.timezone, cron: row.cron,
      interval_minutes: row.interval_ms ? row.interval_ms / minute : null, run_at: runAt, state: row.state, reason: row.reason, revision: row.revision,
      next_at: row.state === 'active' ? row.next_at : null,
      future: row.state === 'active' ? (runAt !== null ? (row.next_at != null ? [Number(row.next_at)] : []) : previewTimes(timing(row), this.clock(), 3)) : [],
      runs: runs.map(r => ({ id: r.id, trigger: r.trigger, scheduled_at: r.scheduled_at, state: r.state, error: r.error, created_at: r.created_at, updated_at: r.updated_at })),
      can_manage: manageable, created_at: row.created_at, updated_at: row.updated_at };
  }
  async list(actor: ActorContext, chatId: string): Promise<Json> {
    const chat = await this.host.employees.chat(chatId), manageable = await this.readable(actor, chat);
    return { can_manage: manageable, schedules: await this.views(await channelAll(this.store, "SELECT * FROM channel_schedules WHERE chat_id=? AND state<>'deleted' ORDER BY created_at,seq", chat.id), manageable) };
  }
  /** Super-admin global debug listing, including inactive or disconnected chats. */
  async listForAdmin(actor: ActorContext, chatId: string): Promise<Json> {
    assertCurrent(actor);
    authorize(actor, 'platform.manage');
    const chat = await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', chatId);
    if (!chat) return fail(404, 'channel_chat_not_found');
    let manageable = false;
    try {
      const active = await this.host.employees.chat(chatId);
      await this.manage(actor, active);
      manageable = true;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
    }
    return { can_manage: manageable, schedules: await this.views(await channelAll(this.store, "SELECT * FROM channel_schedules WHERE chat_id=? AND state<>'deleted' ORDER BY created_at,seq", chat.id), manageable) };
  }
  preview(input: Json): Json {
    fields(input, ['name', 'prompt', 'timezone', 'cron', 'interval_minutes', 'run_at']);
    const spec = this.spec({ name: 'preview', prompt: 'preview', ...input });
    if (spec.run_at !== null) return { future: [spec.run_at] };
    return { future: previewTimes({ timezone: spec.timezone, start_at: this.clock(), ...(spec.cron ? { cron: spec.cron } : { interval_ms: spec.interval_ms! }) }, this.clock(), 5) };
  }
  async create(actor: ActorContext, chatId: string, input: Json): Promise<Json> {
    fields(input, ['name', 'prompt', 'timezone', 'cron', 'interval_minutes', 'run_at', 'enabled']);
    const chat = await this.host.employees.chat(chatId); await this.manage(actor, chat);
    return { schedule: await this.view(await this.insert(chat, actor.principal_id, input)) };
  }
  /** A timer carried over from a project's daily report plan (#1027): the same chat, rhythm and time zone, run by the chat's
   * own assistant from now on. `by` is the private chat's owner, or for a group the plan's owner, recorded as the author. */
  adopt(chat: Row, by: string, input: Json, id: string): Promise<Row> { return this.insert(chat, by, input, 'channel.schedule.migrated', id); }
  /** A new timer on a chat, recorded as created by `by`: the chat's owner, or a group's binding principal (#851). */
  private async insert(chat: Row, by: string, input: Json, action = 'channel.schedule.created', id = randomId()): Promise<Row> {
    const spec = this.spec(input), now = this.clock(), enabled = input.enabled !== false;
    const row = { ...spec, start_at: now };
    const inserted = (await channelRun(this.store, `INSERT INTO channel_schedules(id,chat_id,kind,owner_id,created_by,name,prompt,timezone,cron,interval_ms,run_at,start_at,state,reason,revision,next_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,1,?,?,?) ON CONFLICT(id) DO NOTHING`, id, chat.id, chat.chat_type === 'p2p' ? 'personal' : 'group', chat.chat_type === 'p2p' ? by : null,
      by, spec.name, this.store.secrets.seal({ prompt: spec.prompt }, 'channel-schedule:' + id), spec.timezone, spec.cron, spec.interval_ms, spec.run_at, now,
      enabled ? 'active' : 'paused', enabled ? this.next(row, now) : null, now, now)).changes;
    if (inserted) this.store.audit(by, action, id, chat.id);
    return this.schedule(id);
  }
  async update(actor: ActorContext, id: string, input: Json): Promise<Json> {
    fields(input, ['expected_revision', 'name', 'prompt', 'timezone', 'cron', 'interval_minutes', 'run_at', 'enabled']);
    const old = await this.schedule(id), chat = await this.host.employees.chat(old.chat_id);
    if (input.expected_revision !== old.revision) fail(409, 'channel_schedule_revision_conflict');
    // Pausing is the one change a platform manager may make to someone else's timer.
    const pauseOnly = Object.keys(input).every(key => key === 'expected_revision' || key === 'enabled') && input.enabled === false;
    if (!(pauseOnly && this.platform(actor))) await this.manage(actor, chat);
    return { schedule: await this.view(await this.change(old, chat, actor.principal_id, input)) };
  }
  /** Changes a timer: a new spec (all of name, prompt, timezone and one timing mode), or only whether it runs. */
  private async change(old: Row, chat: Row, by: string, input: Json): Promise<Row> {
    const id = old.id, now = this.clock();
    const hasSpec = Object.keys(input).some(key => ['name', 'prompt', 'timezone', 'cron', 'interval_minutes', 'run_at'].includes(key));
    if (!hasSpec && old.state === 'completed') fail(409, 'channel_schedule_completed');
    const spec = hasSpec ? this.spec(input) : undefined;
    // Editing a completed one-shot timer with a new future run_at or recurring schedule reactivates it unless enabled=false.
    const enabled = input.enabled === undefined ? (old.state === 'active' || (old.state === 'completed' && !!spec)) : input.enabled === true;
    // A new rhythm starts counting from this save; a resumed timer continues from now, never from missed occurrences.
    const row: Row = spec ? { ...old, ...spec, start_at: now } : old;
    const nextAt = enabled ? this.next(row, now) : null;
    if (enabled && row.run_at != null && nextAt === null) fail(400, 'channel_schedule_run_at_past');
    const updated = await channelRun(this.store, `UPDATE channel_schedules SET name=?,prompt=?,timezone=?,cron=?,interval_ms=?,run_at=?,start_at=?,state=?,reason=?,revision=revision+1,next_at=?,updated_at=? WHERE id=? AND revision=? AND state<>'deleted' RETURNING *`,
      row.name, spec ? this.store.secrets.seal({ prompt: spec.prompt }, 'channel-schedule:' + id) : old.prompt, row.timezone, row.cron ?? null, row.interval_ms ?? null, row.run_at ?? null, row.start_at,
      enabled ? 'active' : 'paused', enabled ? null : old.state === 'paused' ? old.reason : 'user_paused', nextAt, now, id, old.revision);
    if (!updated.changes) return fail(409, 'channel_schedule_revision_conflict');
    this.store.audit(by, 'channel.schedule.' + (spec ? 'updated' : enabled ? 'resumed' : 'paused'), id, chat.id);
    return updated.rows[0]!;
  }
  async remove(actor: ActorContext, id: string, input: Json): Promise<Json> {
    fields(input, ['expected_revision']);
    const old = await this.schedule(id); await this.manage(actor, await this.host.employees.chat(old.chat_id));
    if (input.expected_revision !== old.revision) fail(409, 'channel_schedule_revision_conflict');
    await this.drop(old, actor.principal_id);
    return { id, state: 'deleted' };
  }
  private async drop(old: Row, by: string): Promise<void> {
    const result = await channelRun(this.store, "UPDATE channel_schedules SET state='deleted',next_at=NULL,revision=revision+1,updated_at=? WHERE id=? AND revision=? AND state<>'deleted'", this.clock(), old.id, old.revision);
    if (!result.changes) fail(409, 'channel_schedule_revision_conflict');
    this.store.audit(by, 'channel.schedule.deleted', old.id, old.chat_id);
  }

  // --- From the conversation (#851) ------------------------------------------------------------------------------------
  /**
   * The timers of the conversation an assistant answers in, managed from the chat itself. A private chat's management
   * assistant acts for the chat's owner, checked as in the console. A group's assistant acts for the group: any member may
   * manage this group's timers whenever the group binding is active and usable, independent of GitHub write permissions;
   * the binding's principal is recorded as the author. Actions: list, create, update, pause, resume, delete.
   */
  async conversation(chatId: string, caller: { actor: ActorContext } | { binding: string }, input: Json): Promise<Json> {
    fields(input, ['action', 'id', 'name', 'prompt', 'timezone', 'cron', 'interval_minutes', 'run_at']);
    const chat = await this.host.employees.chat(chatId);
    let by: string;
    if ('actor' in caller) {
      if (chat.chat_type !== 'p2p') fail(403, 'channel_schedule_forbidden');
      await this.manage(caller.actor, chat); by = caller.actor.principal_id;
    } else {
      const binding = chat.chat_type === 'p2p' ? undefined : await this.host.serviceBindings.active(chat.id);
      if (!binding || binding.id !== caller.binding) fail(403, 'channel_schedule_forbidden');
      await this.host.serviceBindings.assertUsable(binding!);
      by = String(binding!.principal_id);
    }
    const action = String(input.action);
    if (action === 'list') return { schedules: await this.views(await channelAll(this.store, "SELECT * FROM channel_schedules WHERE chat_id=? AND state<>'deleted' ORDER BY created_at,seq", chat.id)) };
    const { action: _, id, ...spec } = input;
    if (action === 'create') return { schedule: await this.view(await this.insert(chat, by, { timezone: 'Asia/Shanghai', ...spec })) };
    if (!['update', 'pause', 'resume', 'delete'].includes(action)) return fail(400, 'channel_schedule_action_invalid', 'action');
    const old = await this.schedule(text(id, 64));
    if (old.chat_id !== chat.id) fail(404, 'channel_schedule_not_found');
    if (action === 'delete') { await this.drop(old, by); return { id: old.id, state: 'deleted' }; }
    if (action !== 'update') return { schedule: await this.view(await this.change(old, chat, by, { enabled: action === 'resume' })) };
    // An update names only what changes; the rest is the timer's current spec, and a new timing mode replaces the old one.
    const current = this.render(old, [], true), timingChanged = spec.cron !== undefined || spec.interval_minutes !== undefined || spec.run_at !== undefined;
    return { schedule: await this.view(await this.change(old, chat, by, { name: current.name, prompt: current.prompt, timezone: current.timezone,
      ...(timingChanged ? {} : current.cron ? { cron: current.cron } : current.run_at != null ? { run_at: current.run_at } : { interval_minutes: current.interval_minutes }), ...spec })) };
  }

  // --- From the management assistant (#1362) ---------------------------------------------------------------------------
  /** Bound groups whose timers the actor may manage, by the console's rule: whoever may manage the group's enabled, usable binding. */
  async groups(actor: ActorContext): Promise<Row[]> {
    const groups: Row[] = [];
    for (const row of await channelAll(this.store, "SELECT c.id FROM channel_service_bindings b JOIN channel_chats c ON c.id=b.chat_id WHERE b.enabled=1 AND c.chat_type<>'p2p' ORDER BY c.id")) {
      try { const chat = await this.host.employees.chat(row.id); await this.manage(actor, chat); groups.push(chat); }
      catch (error) { if (!(error instanceof HttpError)) throw error; }
    }
    return groups;
  }
  /**
   * The group_schedules tool: the console's group timer calls (list, create, update, remove) for the current person, with the
   * same checks and the person recorded as the author, so the timers run as the group's assistant like any other. Private chat
   * timers are left to conversation_schedules. An update names only what changes and the timer's current revision is read here.
   */
  async managed(actor: ActorContext, input: Json): Promise<Json> {
    fields(input, ['action', 'group_id', 'id', 'name', 'prompt', 'timezone', 'cron', 'interval_minutes', 'run_at']);
    const { action, group_id: group, id, ...spec } = input;
    if (action === 'groups') {
      const groups = await this.groups(actor), profiles = await chatProfiles(this.store, groups.map(chat => String(chat.id)));
      return { groups: groups.map(chat => ({ group_id: chat.id, name: profiles.get(String(chat.id))?.display_name || null, chat_id: chat.chat_id })) };
    }
    const chat = async (value: unknown) => {
      const row = await this.host.employees.chat(text(value, 64));
      if (row.chat_type === 'p2p') fail(400, 'group_chat_required', 'group_id');
      return row;
    };
    if (action === 'list') return this.list(actor, (await chat(group)).id);
    if (action === 'create') return this.create(actor, (await chat(group)).id, { timezone: 'Asia/Shanghai', ...spec });
    if (!['update', 'pause', 'resume', 'delete'].includes(String(action))) return fail(400, 'channel_schedule_action_invalid', 'action');
    const old = await this.schedule(text(id, 64));
    if (old.kind !== 'group') fail(404, 'channel_schedule_not_found');
    if (action === 'delete') return this.remove(actor, old.id, { expected_revision: old.revision });
    if (action !== 'update') return this.update(actor, old.id, { expected_revision: old.revision, enabled: action === 'resume' });
    // As in a conversation: the rest is the timer's current spec, and a new timing mode replaces the old one.
    const current = this.render(old, [], true), timingChanged = spec.cron !== undefined || spec.interval_minutes !== undefined || spec.run_at !== undefined;
    return this.update(actor, old.id, { expected_revision: old.revision, name: current.name, prompt: current.prompt, timezone: current.timezone,
      ...(timingChanged ? {} : current.cron ? { cron: current.cron } : current.run_at != null ? { run_at: current.run_at } : { interval_minutes: current.interval_minutes }), ...spec });
  }
  /** Run once now, whatever the timer's rhythm; one run of a timer at a time. */
  async runNow(actor: ActorContext, id: string, input: Json): Promise<Json> {
    fields(input, []);
    const row = await this.schedule(id); await this.manage(actor, await this.host.employees.chat(row.chat_id));
    await engineInstance(this.store).start(this.store.pg);
    const now = this.clock();
    const deferInitial = row.kind === 'group' && this.host.chatBusy(String(row.chat_id));
    const run = await channelTransaction(this.store, async () => {
      const current = await channelGet(this.store, "SELECT revision FROM channel_schedules WHERE id=? AND state<>'deleted' FOR UPDATE", id);
      if (current?.revision !== row.revision) fail(409, 'channel_schedule_revision_conflict');
      if (await this.busy(id)) fail(409, 'channel_schedule_running');
      return this.claim(row, 'manual:' + randomId(), now, 'manual', actor.principal_id, 'running', null, { pendingDispatch: deferInitial });
    });
    if (!run) return fail(409, 'channel_schedule_running');
    if (deferInitial) await this.attachOrDefer(row, run, now, 'manual');
    else await this.startOrMerge(row, run, now, 'manual');
    return { run: { id: run, state: 'running' }, schedule: await this.view(await this.schedule(id)) };
  }

  // --- Firing ----------------------------------------------------------------------------------------------------------
  /** Check on the same connection after locking the schedule, including work owned by other instances. */
  private async busy(id: string): Promise<boolean> {
    return this.running.has(id) || !!await channelGet(this.store, "SELECT 1 FROM channel_schedule_runs WHERE schedule_id=? AND state='running' LIMIT 1", id);
  }
  /** One run per logical occurrence: UNIQUE(schedule_id, logical_key) holds across restarts and concurrent workers. */
  private async claim(
    row: Row,
    key: string,
    at: number,
    trigger: 'timer' | 'manual',
    by: string | null,
    state = 'running',
    error: string | null = null,
    options: { pendingDispatch?: boolean; turnId?: string | null } = {},
  ): Promise<string | null> {
    const id = randomId(), now = this.clock();
    const pendingDispatch = options.pendingDispatch ? 1 : 0;
    const owner = state === 'running' && !pendingDispatch ? engineInstance(this.store).id : null;
    const result = await channelRun(
      this.store,
      `INSERT OR IGNORE INTO channel_schedule_runs(id,schedule_id,logical_key,trigger,scheduled_at,state,error,schedule_revision,turn_id,started_by,created_at,updated_at,engine_owner,pending_dispatch)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, row.id, key, trigger, at, state, error, row.revision, options.turnId ?? null, by, now, now, owner, pendingDispatch,
    );
    return Number(result.changes) ? id : null;
  }
  private scheduleItem(row: Row, runId: string, scheduledAt: number, trigger: 'timer' | 'manual', recovered = false): TurnScheduleItem {
    return {
      run_id: runId,
      schedule_id: String(row.id),
      name: String(row.name),
      prompt: this.prompt(row),
      timezone: String(row.timezone),
      scheduled_at: scheduledAt,
      trigger,
      ...(recovered ? { recovered: true } : {}),
    };
  }
  private async deferPendingDispatch(run: string): Promise<void> {
    const updated = await channelRun(
      this.store,
      `UPDATE channel_schedule_runs r
       SET pending_dispatch=1,turn_id=NULL,engine_owner=NULL,updated_at=?
       WHERE r.id=? AND r.state='running'
         AND NOT EXISTS (
           SELECT 1 FROM channel_turn_schedule_inputs i
           WHERE i.run_id=r.id AND i.state IN ('pending','injected')
         )`,
      this.clock(),
      run,
    );
    if (updated.changes) await notifyChannelWork(this.store);
  }
  private async attachOrDefer(row: Row, run: string, scheduledAt: number, trigger: 'timer' | 'manual', recovered = false): Promise<void> {
    const mergedTurn = await this.host.turnMessages.mergeScheduleRecorded(
      String(row.chat_id),
      this.scheduleItem(row, run, scheduledAt, trigger, recovered),
    );
    if (mergedTurn) return;
    await this.deferPendingDispatch(run);
  }
  private async startOrMerge(row: Row, run: string, scheduledAt: number, trigger: 'timer' | 'manual', recovered = false): Promise<void> {
    if (row.kind === 'group' && this.host.chatBusy(String(row.chat_id))) {
      await this.attachOrDefer(row, run, scheduledAt, trigger, recovered);
      return;
    }
    this.start(row, run, { recovered });
  }
  /** Captures waiting pending_dispatch runs and newly due group schedules when a compatible group turn opens or resumes (#379). */
  async captureForTurn(chatId: string, turnId: string): Promise<TurnScheduleItem[]> {
    if (this.stopped || safeShutdown.pausing) return [];
    const now = this.clock();
    await engineInstance(this.store).start(this.store.pg);
    const owner = engineInstance(this.store).id;
    const captured: TurnScheduleItem[] = [];
    await channelTransaction(this.store, async () => {
      const pending = await channelAll(
        this.store,
        `SELECT r.id AS run_id,r.schedule_id,r.trigger,r.scheduled_at,r.schedule_revision,r.was_injected,
                s.name,s.prompt,s.timezone,s.run_at
         FROM channel_schedule_runs r
         JOIN channel_schedules s ON s.id=r.schedule_id
         WHERE s.chat_id=? AND s.kind='group' AND r.state='running' AND r.pending_dispatch=1
         ORDER BY r.created_at,r.seq
         LIMIT 20
         FOR UPDATE OF r SKIP LOCKED`,
        chatId,
      );
      for (const row of pending) {
        if (row.trigger === 'timer' && now - Number(row.scheduled_at) > grace) {
          await channelRun(
            this.store,
            "UPDATE channel_schedule_runs SET state='skipped',error='channel_schedule_missed',pending_dispatch=0,updated_at=? WHERE id=? AND state='running'",
            now,
            row.run_id,
          );
          if (row.run_at != null) {
            await channelRun(
              this.store,
              "UPDATE channel_schedules SET state='completed',reason='channel_schedule_missed',next_at=NULL,revision=revision+1,updated_at=? WHERE id=? AND state='active' AND revision=? AND run_at IS NOT NULL",
              now,
              row.schedule_id,
              row.schedule_revision,
            );
          }
          continue;
        }
        const inserted = await channelRun(
          this.store,
          "INSERT OR IGNORE INTO channel_turn_schedule_inputs(turn_id,run_id,schedule_id,chat_id,state,created_at) VALUES(?,?,?,?,'pending',?)",
          turnId,
          row.run_id,
          row.schedule_id,
          chatId,
          now,
        );
        if (!inserted.changes) continue;
        await channelRun(
          this.store,
          "UPDATE channel_schedule_runs SET turn_id=?,pending_dispatch=0,engine_owner=?,updated_at=? WHERE id=? AND state='running'",
          turnId,
          owner,
          now,
          row.run_id,
        );
        captured.push({
          run_id: String(row.run_id),
          schedule_id: String(row.schedule_id),
          name: String(row.name),
          prompt: this.prompt({ id: row.schedule_id, prompt: row.prompt }),
          timezone: String(row.timezone),
          scheduled_at: Number(row.scheduled_at),
          trigger: row.trigger as 'timer' | 'manual',
          ...(Number(row.was_injected) > 0 ? { recovered: true } : {}),
        });
      }

      const dueRows = await channelAll(
        this.store,
        `SELECT * FROM channel_schedules
         WHERE chat_id=? AND kind='group' AND state='active' AND next_at IS NOT NULL AND next_at<=?
         ORDER BY next_at,seq
         LIMIT 20
         FOR UPDATE SKIP LOCKED`,
        chatId,
        now,
      );
      for (const row of dueRows) {
        const due = Number(row.next_at), late = now - due > grace, oneshot = row.run_at != null;
        if (late) continue;
        if (await this.busy(String(row.id))) continue;
        await channelRun(this.store, 'UPDATE channel_schedules SET next_at=?,updated_at=? WHERE id=?', oneshot ? null : this.next(row, now), now, row.id);
        const runId = await this.claim(row, 'timer:' + due, due, 'timer', null, 'running', null, { turnId });
        if (!runId) continue;
        await channelRun(
          this.store,
          "INSERT OR IGNORE INTO channel_turn_schedule_inputs(turn_id,run_id,schedule_id,chat_id,state,created_at) VALUES(?,?,?,?,'pending',?)",
          turnId,
          runId,
          row.id,
          chatId,
          now,
        );
        captured.push(this.scheduleItem(row, runId, due, 'timer'));
      }
    });
    return captured;
  }
  /** Loads merged schedule inputs already recorded on a turn (for maintenance-paused turn resumption). */
  async loadForTurn(turnId: string): Promise<Array<{ item: TurnScheduleItem; state: string }>> {
    const rows = await channelAll(
      this.store,
      `SELECT i.state AS input_state,r.id AS run_id,r.schedule_id,r.trigger,r.scheduled_at,r.was_injected,
              s.name,s.prompt,s.timezone
       FROM channel_turn_schedule_inputs i
       JOIN channel_schedule_runs r ON r.id=i.run_id
       JOIN channel_schedules s ON s.id=i.schedule_id
       WHERE i.turn_id=? AND i.state IN ('pending','injected')
       ORDER BY i.created_at,r.seq`,
      turnId,
    );
    return rows.map(row => ({
      state: String(row.input_state),
      item: {
        run_id: String(row.run_id),
        schedule_id: String(row.schedule_id),
        name: String(row.name),
        prompt: this.prompt({ id: row.schedule_id, prompt: row.prompt }),
        timezone: String(row.timezone),
        scheduled_at: Number(row.scheduled_at),
        trigger: row.trigger as 'timer' | 'manual',
        ...(Number(row.was_injected) > 0 ? { recovered: true } : {}),
      },
    }));
  }
  /** Re-verifies that a merged schedule run and its chat authority are still valid. */
  async verifyMergedRun(scheduleId: string, runId: string): Promise<void> {
    await this.guard(scheduleId, runId);
  }
  /** Merged schedule run ids that were actually injected into `turnId`. */
  async mergedInjectedForTurn(turnId: string): Promise<string[]> {
    const rows = await channelAll(
      this.store,
      "SELECT run_id FROM channel_turn_schedule_inputs WHERE turn_id=? AND state='injected' ORDER BY created_at",
      turnId,
    );
    return rows.map(row => String(row.run_id));
  }
  /** Marks every schedule run injected into `turnId` as completed/silent together with the turn's delivery commit. */
  async completeMergedForTurn(turnId: string, state: 'completed' | 'silent', outbox?: string): Promise<void> {
    const rows = await channelAll(
      this.store,
      "SELECT run_id FROM channel_turn_schedule_inputs WHERE turn_id=? AND state='injected' FOR UPDATE",
      turnId,
    );
    if (!rows.length) return;
    await channelRun(
      this.store,
      "UPDATE channel_turn_schedule_inputs SET state='answered',outbox_id=? WHERE turn_id=? AND state='injected'",
      outbox ?? null,
      turnId,
    );
    for (const row of rows) {
      const runId = String(row.run_id);
      await channelRun(this.store, 'UPDATE channel_schedule_runs SET turn_id=? WHERE id=? AND turn_id IS NULL', turnId, runId);
      await this.finish(runId, state, null, outbox);
    }
  }
  /** Console projection of schedule runs merged into a group turn. */
  async listMergedForTurn(turnId: string): Promise<Json[]> {
    const rows = await channelAll(
      this.store,
      `SELECT i.run_id,i.schedule_id,i.state,i.created_at,i.injected_at,s.name,r.trigger,r.scheduled_at
       FROM channel_turn_schedule_inputs i
       JOIN channel_schedule_runs r ON r.id=i.run_id
       JOIN channel_schedules s ON s.id=i.schedule_id
       WHERE i.turn_id=?
       ORDER BY i.created_at,r.seq`,
      turnId,
    );
    return rows.map(row => ({
      run_id: row.run_id,
      schedule_id: row.schedule_id,
      name: row.name,
      trigger: row.trigger,
      scheduled_at: row.scheduled_at,
      state: row.state,
      created_at: row.created_at,
      injected_at: row.injected_at,
    }));
  }
  tick(): Promise<void> {
    return this.tickRunner.run();
  }
  private async runTick(): Promise<void> {
    if (this.stopped) return;
    const now = this.clock();
    // Phase 1: Re-dispatch previously claimed runs waiting in pending_dispatch (released from a sealed/failed/crashed turn
    // or deferred while the chat was busy).
    for (const pending of await channelAll(
      this.store,
      `SELECT r.id AS run_id,r.schedule_id,r.trigger,r.scheduled_at,r.schedule_revision,r.was_injected,
              s.chat_id,s.kind,s.owner_id,s.created_by,s.name,s.prompt,s.timezone,s.cron,s.interval_ms,s.run_at,s.start_at,s.conversation_id
       FROM channel_schedule_runs r
       JOIN channel_schedules s ON s.id=r.schedule_id
       WHERE r.state='running' AND r.pending_dispatch=1
       ORDER BY r.created_at,r.seq
       LIMIT 20`,
    )) {
      if (this.stopped) return;
      const runId = String(pending.run_id), scheduleId = String(pending.schedule_id);
      const late = pending.trigger === 'timer' && now - Number(pending.scheduled_at) > grace;
      if (late) {
        await channelTransaction(this.store, async () => {
          const locked = await channelGet(this.store, "SELECT id FROM channel_schedule_runs WHERE id=? AND state='running' AND pending_dispatch=1 FOR UPDATE", runId);
          if (!locked) return;
          await channelRun(this.store, "UPDATE channel_schedule_runs SET state='skipped',error='channel_schedule_missed',pending_dispatch=0,updated_at=? WHERE id=?", now, runId);
          if (pending.run_at != null) {
            await channelRun(
              this.store,
              "UPDATE channel_schedules SET state='completed',reason='channel_schedule_missed',next_at=NULL,revision=revision+1,updated_at=? WHERE id=? AND state='active' AND revision=? AND run_at IS NOT NULL",
              now,
              scheduleId,
              pending.schedule_revision,
            );
          }
        });
        continue;
      }
      if (safeShutdown.pausing || this.running.has(scheduleId)) continue;
      const chatId = String(pending.chat_id);
      const chatBusy = pending.kind === 'group' && this.host.chatBusy(chatId);
      const canMerge = chatBusy && this.host.turnMessages.acceptingSchedules(chatId);
      if (chatBusy && !canMerge) continue;
      await engineInstance(this.store).start(this.store.pg);
      const owner = engineInstance(this.store).id;
      const taken = await channelTransaction(this.store, async () => {
        const res = await channelRun(
          this.store,
          "UPDATE channel_schedule_runs SET pending_dispatch=0,engine_owner=?,updated_at=? WHERE id=? AND state='running' AND pending_dispatch=1",
          owner,
          now,
          runId,
        );
        return res.changes > 0;
      });
      if (!taken) continue;
      const scheduleRow: Row = {
        id: scheduleId,
        chat_id: chatId,
        kind: pending.kind,
        owner_id: pending.owner_id,
        created_by: pending.created_by,
        name: pending.name,
        prompt: pending.prompt,
        timezone: pending.timezone,
        cron: pending.cron,
        interval_ms: pending.interval_ms,
        run_at: pending.run_at,
        start_at: pending.start_at,
        revision: pending.schedule_revision,
        conversation_id: pending.conversation_id,
      };
      const recovered = Number(pending.was_injected) > 0;
      if (canMerge) await this.attachOrDefer(scheduleRow, runId, Number(pending.scheduled_at), pending.trigger as 'timer' | 'manual', recovered);
      else await this.startOrMerge(scheduleRow, runId, Number(pending.scheduled_at), pending.trigger as 'timer' | 'manual', recovered);
    }

    if (this.stopped) return;
    // Phase 2: Claim newly due active schedules.
    for (const row of (await channelAll(this.store, "SELECT * FROM channel_schedules WHERE state='active' AND next_at IS NOT NULL AND next_at<=? ORDER BY next_at,seq LIMIT 20", now))) {
      if (this.stopped) return;
      const due = row.next_at, late = now - due > grace, previous = this.running.has(row.id), oneshot = row.run_at != null;
      const chatId = String(row.chat_id);
      const chatBusy = row.kind === 'group' && this.host.chatBusy(chatId);
      const canMerge = chatBusy && this.host.turnMessages.acceptingSchedules(chatId);
      // When a group chat is busy and not accepting schedules (starting -> its open() will capture this due row;
      // closing/streaming or incompatible read-only/task-result turn -> stays due within grace until free), leave next_at intact.
      if (!late && !previous && chatBusy && !canMerge) continue;
      // Safe shutdown (#1463): no timer starts while paused; the occurrence stays due for the new version (within the grace).
      if (!late && !previous && safeShutdown.pausing) continue;
      // A manual run of a one-shot timer finishes first; keep the one-shot occurrence due within the grace period.
      if (oneshot && !late && previous) continue;
      await engineInstance(this.store).start(this.store.pg);
      const claimed = await channelTransaction(this.store, async () => {
        // The row lock makes one worker advance this occurrence; another one finds next_at moved on.
        if ((await channelGet(this.store, 'SELECT next_at FROM channel_schedules WHERE id=? AND state=? AND revision=? FOR UPDATE', row.id, 'active', row.revision))?.next_at !== due) return null;
        const busy = await this.busy(row.id);
        if (oneshot && late) {
          await channelRun(this.store, "UPDATE channel_schedules SET state='completed',reason='channel_schedule_missed',next_at=NULL,revision=revision+1,updated_at=? WHERE id=?", now, row.id);
          await this.claim(row, 'timer:' + due, due, 'timer', null, 'skipped', 'channel_schedule_missed');
          return null;
        }
        if (oneshot && busy) return null;
        await channelRun(this.store, 'UPDATE channel_schedules SET next_at=?,updated_at=? WHERE id=?', oneshot ? null : this.next(row, now), now, row.id);
        const run = await this.claim(row, 'timer:' + due, due, 'timer', null, late || busy ? 'skipped' : 'running',
          late ? 'channel_schedule_missed' : busy ? 'channel_schedule_previous_run_active' : null,
          { pendingDispatch: !late && !busy && canMerge });
        return late || busy ? null : run;
      });
      if (!claimed) continue;
      if (canMerge) await this.attachOrDefer(row, claimed, due, 'timer');
      else await this.startOrMerge(row, claimed, due, 'timer');
    }
  }
  /** Retry a passing fault sooner than the timer's own rhythm, backing off per failed run: 1, 2, 4 … minutes up to 30. The
   * occurrence already planned stays the upper bound, so a retry never moves the timer past its own schedule. The run's
   * revision must still be the current one: a timer edited while the run was in flight keeps its new plan untouched. */
  private async retry(row: Row, revision: number): Promise<void> {
    const history = (await channelAll(this.store, "SELECT state FROM channel_schedule_runs WHERE schedule_id=? ORDER BY created_at DESC,seq DESC LIMIT 8", row.id));
    let failed = 0; for (const run of history) { if (run.state !== 'failed') break; failed++; }
    const now = this.clock(), delay = Math.min(30 * minute, minute * 2 ** Math.min(Math.max(failed - 1, 0), 5));
    const next = (await channelGet(this.store, 'SELECT next_at FROM channel_schedules WHERE id=?', row.id))?.next_at as number | null | undefined;
    await channelRun(this.store, "UPDATE channel_schedules SET next_at=?,updated_at=? WHERE id=? AND state='active' AND revision=?", next == null ? now + delay : Math.min(now + delay, next), now, row.id, revision);
  }
  private start(row: Row, run: string, options: { recovered?: boolean } = {}): void {
    const exec = () => this.execute(row, run, options);
    // Reserve the group's exclusive lock synchronously before any await so a second timer in the same tick
    // immediately observes chatBusy(chat_id) === true and cannot race into channel_chat_busy (#379).
    let runPromise: Promise<void>;
    if (row.kind === 'group') {
      try { runPromise = this.host.exclusive(String(row.chat_id), exec); }
      catch (error) { runPromise = Promise.reject(error); }
    } else {
      runPromise = exec();
    }
    const work = runPromise.catch(async error => {
      if (this.stopped) return; // Shutdown: restart records the run as interrupted.
      const reason = code(error);
      // Belt-and-suspenders: if an extreme microsecond race still hits channel_chat_busy, defer safely without
      // marking the run failed, pausing a one-shot timer, or sending a maintainer ops alert.
      if (reason === 'channel_chat_busy' && row.kind === 'group') {
        await this.deferPendingDispatch(run);
        return;
      }
      const isWithdrawn = withdrawn(error), isTransient = transient(error);
      // The failed run and a withdrawn or non-retryable one-shot schedule transition commit together.
      const failed = await channelTransaction(this.store, async () => {
        const now = this.clock();
        const updated = await channelRun(this.store, "UPDATE channel_schedule_runs SET state='failed',error=?,pending_dispatch=0,updated_at=? WHERE id=? AND state='running' RETURNING trigger,schedule_revision", reason, now, run);
        const done = updated.rows[0];
        if (isWithdrawn) {
          await channelRun(this.store, "UPDATE channel_schedules SET state='paused',reason=?,next_at=NULL,revision=revision+1,updated_at=? WHERE id=? AND state='active' AND revision=?", reason, now, row.id, row.revision);
        } else if (!isTransient && done?.trigger === 'timer' && row.run_at != null) {
          await channelRun(this.store, "UPDATE channel_schedules SET state='paused',reason=?,next_at=NULL,revision=revision+1,updated_at=? WHERE id=? AND state='active' AND revision=? AND run_at IS NOT NULL AND next_at IS NULL", reason, now, row.id, Number(done.schedule_revision));
        }
        return done;
      });
      if (isWithdrawn) return;
      // A passing fault fails only this run; the timer stays active. Only a timer run may move the plan: a manual run must not.
      if (isTransient && failed?.trigger === 'timer') await this.retry(row, Number(failed.schedule_revision));
      if (row.kind === 'group') await this.host.notifyGroupBackgroundFailure(String(row.chat_id), error, { source: 'schedule', sourceId: run, label: `定时任务「${row.name}」` });
      else if (!(error instanceof HttpError || error instanceof TaskError)) {
        console.error('[channels] unexpected personal schedule error:', {
          chat_id: String(row.chat_id),
          schedule_id: String(row.id),
          run_id: run,
          code: reason,
          detail: unexpectedErrorSummary(error, [configuredRedactor(this.store)]),
        });
      }
    }).catch(error => console.error('[channel] schedule completion failed:', error))
      .finally(() => { if (this.running.get(row.id) === work) this.running.delete(row.id); });
    this.running.set(row.id, work);
  }
  /** Before the run, every tool call and the send: this run is still active and the chat's authority still holds.
   * Schedule edits, pauses or deletions affect only future triggers and never terminate an in-flight run. */
  private async guard(id: string, run: string): Promise<void> {
    if (this.stopped) fail(409, 'channel_stopped');
    // The schedule metadata and the run in one query.
    const row = await channelGet(this.store, `SELECT s.chat_id,s.kind,s.owner_id,r.id AS run_id,r.state AS run_state
      FROM channel_schedules s LEFT JOIN channel_schedule_runs r ON r.id=? AND r.schedule_id=s.id WHERE s.id=?`, run, id);
    if (!row || row.run_id === null || row.run_state !== 'running') fail(409, 'channel_schedule_run_inactive');
    const chat = await this.host.employees.chat(row!.chat_id);
    if (row!.kind === 'personal') { await this.owner(chat, row!.owner_id); return; }
    const binding = await this.host.serviceBindings.active(chat.id);
    if (!binding) fail(403, 'channel_service_binding_disabled');
    await this.host.serviceBindings.assertUsable(binding!);
  }
  private async finish(run: string, state: 'completed' | 'silent' | 'failed', error: string | null, outbox?: string): Promise<void> {
    const now = this.clock();
    const updated = await channelRun(this.store, 'UPDATE channel_schedule_runs SET state=?,error=?,outbox_id=?,pending_dispatch=0,updated_at=? WHERE id=? AND state=? RETURNING schedule_id,trigger,schedule_revision',
      state, error, outbox ?? null, now, run, 'running');
    const done = updated.rows[0];
    if (!done || done.trigger !== 'timer') return;
    if (state === 'completed' || state === 'silent') {
      await channelRun(this.store, "UPDATE channel_schedules SET state='completed',reason=NULL,next_at=NULL,revision=revision+1,updated_at=? WHERE id=? AND state='active' AND revision=? AND run_at IS NOT NULL",
        now, done.schedule_id, done.schedule_revision);
    } else if (state === 'failed') {
      await channelRun(this.store, "UPDATE channel_schedules SET state='paused',reason=?,next_at=NULL,revision=revision+1,updated_at=? WHERE id=? AND state='active' AND revision=? AND run_at IS NOT NULL AND next_at IS NULL",
        error || 'channel_schedule_failed', now, done.schedule_id, done.schedule_revision);
    }
  }
  /**
   * `check` reads the timer, the run and the chat's authority (before the run, before each group tool call and before
   * the send). Authorization of the owner's actor calls its guard synchronously: `guard` throws what the last check
   * found, and while a private run's assistant works the check repeats every second.
   */
  private async execute(row: Row, run: string, options: { recovered?: boolean } = {}): Promise<void> {
    let failure: unknown;
    const check = async () => { try { await this.guard(row.id, run); } catch (error) { failure ??= error; throw error; } };
    const guard = () => { if (this.stopped) fail(409, 'channel_stopped'); if (failure) throw failure; };
    await check();
    const chat = await this.host.employees.chat(row.chat_id), prompt = this.prompt(row);
    if (row.kind === 'personal') await this.personal(row, chat, run, prompt, guard, check);
    else await this.group(row, chat, run, prompt, check, options);
  }
  /**
   * Fixed system framing for a timer turn. Timer/plan turns never receive profile personalization (not even language),
   * so the default presentation dictionary is zh-CN; the en dictionary exists for explicit non-profile callers.
   */
  private frame(row: Row, prompt: string, language: TimerLanguage = 'zh-CN', options: { allowMultiple?: boolean; recovered?: boolean } = {}): string {
    const name = String(row.name);
    const { allowMultiple = false, recovered = false } = options;
    if (language === 'en') {
      const recovery = recovered ? ' Note: this timer run was previously merged into an interrupted turn; verify existing messages and write receipts before repeating any writes.' : '';
      if (allowMultiple) {
        return `This turn was triggered by this group's timer "${name}" at ${new Date(this.clock()).toLocaleString('en-US', { timeZone: row.timezone })} (${row.timezone}); it is not a new chat message.${recovery} Within the current permissions, collect and verify the required data first without opening announcements or empty progress chatter. You may use platform_call (feishu/send_message) to post completed, independent result messages (especially when additional scheduled timers join via incoming_during_turn.scheduled_timers), clearly naming each timer's topic; use your final reply (or one platform_call feishu/card) for the last result, or call stay_silent if all needed messages were already sent or nothing remains to report.\n\n${prompt}`;
      }
      return `This turn was triggered by this conversation's timer "${name}" at ${new Date(this.clock()).toLocaleString('en-US', { timeZone: row.timezone })} (${row.timezone}); it is not a new message.${recovery} Within the current permissions, collect and verify all data first, then give one complete final result (direct reply text or one card staged with set_feishu_card) without progress narration such as starting/loading/running or multiple messages; if the task allows staying silent when there is nothing to report and there is truly nothing, call stay_silent and reply with no text.\n\n${prompt}`;
    }
    const recoveryZh = recovered ? '注意：本次定时运行此前曾并入一个已中断的回合，请先核对群内已有消息与写入回执，避免重复执行写入。' : '';
    if (allowMultiple) {
      return `本条由本群的定时任务「${name}」在 ${new Date(this.clock()).toLocaleString('zh-CN', { timeZone: row.timezone })}（${row.timezone}）触发，不是新发来的消息。${recoveryZh}请在当前权限内先完成数据收集与核对后再发送实质结果，不要输出“开始整理 / 先拉取数据 / 正在执行 / 请稍候”等无实质内容的过程播报。若本轮并入了其他定时任务（incoming_during_turn.scheduled_timers）或需要按任务独立汇报，可调用 platform_call（feishu/send_message）按任务分别发送完整结果并在每条消息或卡片中写明对应定时任务主题，不必把无关定时任务强行拼成一条消息；最终回复用于发出最后一条需要汇报的结果（直接回复文本或通过 platform_call feishu/card 暂存单张卡片）。如果所有需要汇报的结果都已通过 platform_call（feishu/send_message）发完，或任务说明允许在没有需要报告的内容时保持安静且确实没有，请调用 stay_silent 结束，不要回复任何文字。\n\n${prompt}`;
    }
    return `本条由本会话的定时任务「${name}」在 ${new Date(this.clock()).toLocaleString('zh-CN', { timeZone: row.timezone })}（${row.timezone}）触发，不是新发来的消息。${recoveryZh}请在当前权限内先完成全部数据收集与核对，再一次性给出完整最终结果（直接回复文本或通过 set_feishu_card 暂存单张卡片），不要输出“开始整理 / 先拉取数据 / 正在执行”等过程播报，也不要分多条发送；如果任务说明允许在没有需要报告的内容时保持安静，而且确实没有，请调用 stay_silent 结束，不要回复任何文字。\n\n${prompt}`;
  }
  /** The owner's management assistant in a conversation of this timer, under the owner's current authority only. */
  private async personal(row: Row, chat: Row, run: string, prompt: string, guard: () => void, check: () => Promise<void>): Promise<void> {
    const confined = this.host.applicationTenants(chat).length > 0;
    // A lapsed GitHub proof of the owner is checked before their authority is read (#846).
    await this.host.renewal([row.owner_id], { confined });
    const owner = await this.owner(chat, row.owner_id);
    let actor = restrictActor(this.host.personalActor(owner.principal_id, chat, 'api'), guard), management = this.host.management;
    // Through an organization's app a super administrator's grants come from the member cache: reconcile them once first.
    if (confined && !management.service.projects(actor).length && !await this.host.proofLapsed(owner.principal_id, { confined: true })) {
      await this.host.syncPrincipalFromCache(owner.principal_id);
      actor = restrictActor(this.host.personalActor(owner.principal_id, chat, 'api'), guard);
    }
    const expectedScope = this.host.personalScope(actor);
    let conversation = row.conversation_id as string | null;
    if (!conversation || !(await this.store.pg.sql`SELECT 1 FROM management_conversations WHERE id=${conversation} AND principal_id=${actor.principal_id} AND scope=${expectedScope} AND deleted_at IS NULL`).length) {
      conversation = String(((await management.create(actor, { scope: expectedScope })).conversation as Json).id);
      await channelRun(this.store, 'UPDATE channel_schedules SET conversation_id=? WHERE id=?', conversation, row.id);
    }
    const sent = await management.send(actor, conversation, { content: this.frame(row, prompt), source_message: 'schedule:' + run }, { timer: true, origin: 'timer' });
    await channelRun(this.store, 'UPDATE channel_schedule_runs SET message_id=? WHERE id=?', String(sent.id), run);
    const refresh = setInterval(() => { void check().catch(() => {}); }, 1000); refresh.unref();
    try { await management.active.get(String(sent.id))?.work; } finally { clearInterval(refresh); }
    await check();
    assertCurrent(actor);
    const message = (await readMessage(this.store, String(sent.id)))!;
    if (message.state === 'stopped') fail(409, 'conversation_stopped');
    const answer = await lastEvent(this.store, String(message.id), 'reply'), cardEvent = await lastEvent(this.store, String(message.id), 'feishu_card');
    const [counts] = await this.store.pg.sql`SELECT count(*)::int AS operations, (count(*) FILTER (WHERE state<>'succeeded'))::int AS "failedOps"
      FROM management_commands WHERE source_conversation=${conversation} AND source_message=${String(message.source_message)}`;
    const { operations, failedOps } = counts!;
    const reply = answer ? JSON.parse(String(answer.data)) : {};
    const stagedCard = message.state === 'completed' && !failedOps && cardEvent ? JSON.parse(String(cardEvent.data)).card as StagedFeishuCard : undefined;
    if (message.state === 'completed' && !operations && (reply.silent || (!String(reply.text ?? '').trim() && !stagedCard))) { await this.finish(run, 'silent', null); return; }
    const error = await lastEvent(this.store, String(message.id), 'error');
    const replyText = stagedCard && !reply.silent ? '' : await this.host.personalReply(actor, message);
    const protection = { kind: 'channel_schedule', schedule_id: row.id, run_id: run, chat_id: chat.id, principal_id: actor.principal_id, authorization_revision: actor.authorization_revision };
    const cardFence = stagedCard && !reply.silent ? this.host.personalCardFence(chat, actor.principal_id) : undefined;
    await channelTransaction(this.store, async () => {
      const outbox = stagedCard && !reply.silent
        ? await this.host.postCard(chat, stagedCard, 'channel-schedule:' + run, 'schedule:' + run, protection,
            { kind: 'personal', id: actor.principal_id, fence: cardFence! }, { footerNote: `定时任务「${row.name}」` })
        : await this.host.post(chat, `定时任务「${row.name}」\n\n${replyText}`, 'channel-schedule:' + run, 'schedule:' + run, protection);
      await this.finish(run, message.state === 'completed' ? 'completed' : 'failed', message.state === 'completed' ? null : error ? JSON.parse(String(error.data)).error : message.state, outbox);
    });
  }
  /** One turn of the group's bound service role, with the group's scope and permissions; concurrent group timers and messages may merge into it (#379). */
  private async group(row: Row, chat: Row, run: string, prompt: string, guard: () => Promise<void>, options: { recovered?: boolean } = {}): Promise<void> {
    const binding = await this.host.serviceBindings.active(chat.id);
    if (!binding) return fail(403, 'channel_service_binding_disabled');
    const protection = (turn: string, fence: string, stage?: number) => ({
      kind: 'channel_schedule',
      schedule_id: row.id,
      run_id: run,
      chat_id: chat.id,
      binding_id: binding.id,
      binding_revision: binding.revision,
      turn_id: turn,
      source_fence: fence,
      ...(stage !== undefined ? { stage } : {}),
    });
    // Exclusive chat ownership is acquired synchronously by start() before entering execute().
    // The group runs on its grantors' authority: lapsed GitHub proofs are checked first (#846), while the run already
    // holds the chat so concurrent messages and due timers wait and merge when the turn opens admission.
    await this.host.renewal((await this.host.serviceBindings.grants(binding)).map(g => String(g.grantor_id)));
    const result = await this.host.serviceSessions.run({
      chat,
      binding,
      source_message: 'schedule:' + run,
      request: this.frame(row, prompt, 'zh-CN', { allowMultiple: true, recovered: options.recovered }),
      allowSilence: true,
      schedule: { name: row.name, guard },
      stage: async m => this.host.post(
        chat,
        m.text,
        'channel-schedule:' + run + ':stage:' + m.sequence,
        'schedule:' + run,
        protection(m.turn_id, m.fence, m.sequence),
      ),
    });
    await channelRun(this.store, 'UPDATE channel_schedule_runs SET turn_id=? WHERE id=?', result.id, run);
    this.host.clearGroupFailureCooldown(String(chat.id));
    try {
      await guard();
      await this.host.serviceBindings.assertUsable(binding);
      if (await this.host.serviceBindings.fence(chat.id) !== result.fence) fail(409, 'conversation_source_changed');
      await channelTransaction(this.store, async () => {
        const mergedRuns = await this.mergedInjectedForTurn(result.id);
        const stagedRow = await channelGet(
          this.store,
          'SELECT outbox_id FROM channel_service_turn_messages WHERE turn_id=? AND outbox_id IS NOT NULL ORDER BY sequence DESC LIMIT 1',
          result.id,
        );
        const stagedOutbox = stagedRow?.outbox_id ? String(stagedRow.outbox_id) : undefined;
        // Preserve the single-timer heading/footer prefix only for standalone single-message timer turns;
        // when additional timers merged into this turn or messages were split via send_message, never stamp
        // the first timer's name onto a final reply or card that may belong to another timer.
        const applySingleTimerLabel = mergedRuns.length === 0 && !stagedOutbox;
        let outbox: string | undefined;
        if (result.silent || (!result.message.trim() && !result.card)) {
          // No final message; if staged messages were delivered via send_message, runs still settle as completed.
        } else if (result.card) {
          outbox = await this.host.postCard(
            chat,
            result.card,
            'channel-schedule:' + run,
            'schedule:' + run,
            protection(result.id, result.fence),
            { kind: 'group', id: binding.id, fence: result.fence },
            applySingleTimerLabel ? { footerNote: `定时任务「${row.name}」` } : undefined,
          );
        } else {
          const body = applySingleTimerLabel ? `定时任务「${row.name}」\n\n${result.message}` : result.message;
          outbox = await this.host.post(chat, body, 'channel-schedule:' + run, 'schedule:' + run, protection(result.id, result.fence));
        }
        const effectiveOutbox = outbox ?? stagedOutbox;
        const finalState: 'completed' | 'silent' = effectiveOutbox ? 'completed' : 'silent';
        await this.finish(run, finalState, null, effectiveOutbox);
        await this.completeMergedForTurn(result.id, finalState, effectiveOutbox);
        await this.host.turnMessages.complete(result.id, effectiveOutbox);
      });
    } catch (error) { await this.host.turnMessages.release(result.id); throw error; }
  }

  // --- Checks for other paths ------------------------------------------------------------------------------------------
  /** Sending a timer's result: the run and its chat still match and the chat's authority is unchanged since the run.
   * Schedule edits, pauses or deletions affect only future triggers and never block an in-flight or finished run's delivery. */
  async guardDelivery(protection: Json): Promise<void> {
    const row = await channelGet(this.store, `SELECT s.chat_id,s.kind,r.id AS run_id,r.state AS run_state
      FROM channel_schedules s LEFT JOIN channel_schedule_runs r ON r.id=? AND r.schedule_id=s.id WHERE s.id=?`,
      String(protection.run_id ?? ''), String(protection.schedule_id));
    if (!row || row.run_id === null) fail(409, 'channel_schedule_run_inactive');
    const chat = await this.host.employees.chat(String(protection.chat_id));
    if (row!.chat_id !== chat.id) fail(409, 'channel_schedule_run_inactive');
    if (row!.kind === 'personal') {
      if (!['running', 'completed', 'failed'].includes(String(row!.run_state))) fail(409, 'channel_schedule_run_inactive');
      await this.owner(chat, String(protection.principal_id));
      if (revision(this.store, String(protection.principal_id)) !== protection.authorization_revision) fail(409, 'authorization_changed');
      // Keep turn-state validation for any pre-upgrade legacy stage row still draining from channel_outbox.
      if (protection.stage) await this.host.managementTurnLive(String(protection.management_message));
      return;
    }
    if (!['running', 'completed'].includes(String(row!.run_state))) fail(409, 'channel_schedule_run_inactive');
    const binding = await this.host.serviceBindings.get(chat.id);
    if (!binding || binding.id !== protection.binding_id || binding.revision !== protection.binding_revision) fail(409, 'conversation_source_changed');
    await this.host.serviceBindings.assertUsable(binding!);
    // The result needs a completed turn; any pre-upgrade legacy stage row still checks live/completed state.
    await this.host.serviceTurnLive(protection);
  }
  /** A command a group's timer run submits: the run is live and belongs to this group, as a message source would. */
  async sourceOfCommand(command: Row, run: string): Promise<void> {
    const current = (await channelGet(this.store, "SELECT r.*,s.chat_id FROM channel_schedule_runs r JOIN channel_schedules s ON s.id=r.schedule_id WHERE r.id=? AND s.kind='group'", run));
    if (!current || current.chat_id !== command.source_conversation) fail(403, 'channel_command_source_required');
    await this.guard(current!.schedule_id, run);
  }
}
