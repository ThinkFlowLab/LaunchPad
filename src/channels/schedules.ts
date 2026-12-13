import { engineInstance, orphanedOwners } from '../tasks/repo/claims.js';
import { safeShutdown } from '../maintenance/safe-shutdown.js';
import type { Store, Row } from '../storage/database.js';
import { fail, fields, HttpError, randomId, text, type Json } from '../core/security.js';
import { TaskError } from '../agent/common.js';
import { assertCurrent, authorize, restrictActor, revision, type ActorContext } from '../identity/authorization.js';
import { localParts, nextTime, parseCron, previewTimes } from '../schedules/time.js';
import type { ChannelService } from './service.js';
import type { StagedFeishuCard } from './cards.js';
import { chatProfiles } from './profiles.js';
import { lastEvent, readMessage } from '../management/repo.js';
import { channelGet, channelRun, channelTransaction } from './repo.js';
import { channelAll } from './repo.js';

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
  description: 'Timers of this conversation. Each timer runs its prompt here as a new turn of this assistant at its times and posts only a single complete final result here (no mid-turn progress messages); a run with nothing to report may stay silent. '
    + 'action list: the timers. create {name, prompt, cron (5 fields, in timezone) or interval_minutes (at least 5), timezone (IANA, default Asia/Shanghai)}. '
    + 'update {id, and only what changes}; pause, resume or delete {id}. Write the prompt as the complete task to do at each run, including when to stay silent. '
    + 'After creating or changing a timer, tell the person its next run time (next_at and future are epoch milliseconds).',
  parameters: { type: 'object', properties: {
    action: { type: 'string', enum: ['list', 'create', 'update', 'pause', 'resume', 'delete'] }, id: { type: 'string' },
    name: { type: 'string', maxLength: 100 }, prompt: { type: 'string', maxLength: 8000 }, timezone: { type: 'string', maxLength: 64 },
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
    + 'list {group_id}: its timers. create {group_id, name, prompt, cron (5 fields, in timezone) or interval_minutes (at least 5), timezone (IANA, default Asia/Shanghai)}. '
    + 'update {id, and only what changes}; pause, resume or delete {id}. Write the prompt as the task the group\'s assistant does at each run, including when to stay silent. '
    + 'After creating or changing a timer, tell the person its group and next run time as a date and time in the timer\'s time zone (next_at and future are epoch milliseconds; never show the raw number).',
  parameters: { type: 'object', properties: {
    action: { type: 'string', enum: ['groups', 'list', 'create', 'update', 'pause', 'resume', 'delete'] }, group_id: { type: 'string', maxLength: 64 }, id: { type: 'string', maxLength: 64 },
    name: { type: 'string', maxLength: 100 }, prompt: { type: 'string', maxLength: 8000 }, timezone: { type: 'string', maxLength: 64 },
    cron: { type: 'string', maxLength: 120 }, interval_minutes: { type: 'integer', minimum: 5, maximum: 44640 } }, required: ['action'], additionalProperties: false } } };

interface Timing { timezone: string; cron?: string; interval_ms?: number; start_at: number }
const timing = (row: Row): Timing => ({ timezone: row.timezone, start_at: row.start_at, ...(row.cron ? { cron: row.cron } : { interval_ms: row.interval_ms }) });

export class ChannelSchedules {
  private readonly running = new Map<string, Promise<void>>();
  private stopped = false;
  constructor(readonly store: Store, readonly host: ChannelService, readonly clock = () => Date.now()) {
  }
  /** At start: a restarted process cannot resume a model turn, so the run is recorded as interrupted and never replayed. */
  async recover(): Promise<void> {
    const claims = await this.store.pg.sql`SELECT DISTINCT engine_owner FROM channel_schedule_runs WHERE state='running' AND engine_owner IS NOT NULL`;
    const dead = await orphanedOwners(this.store, claims.map(row => String(row.engine_owner)));
    await this.store.pg.sql`UPDATE channel_schedule_runs SET state='failed',error='channel_schedule_interrupted',updated_at=${this.clock()}
      WHERE state='running' AND (engine_owner IS NULL OR engine_owner=ANY(${dead}::text[]))`;
  }
  close(): void { this.stopped = true; }
  async drain(): Promise<void> { await Promise.allSettled([...this.running.values()]); }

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
  private async schedule(id: string): Promise<Row> {
    const row = (await channelGet(this.store, "SELECT * FROM channel_schedules WHERE id=? AND state<>'deleted'", id));
    if (!row) return fail(404, 'channel_schedule_not_found');
    return row;
  }

  // --- Configuration ---------------------------------------------------------------------------------------------------
  private spec(input: Json): { name: string; prompt: string; timezone: string; cron: string | null; interval_ms: number | null } {
    const name = text(input.name, 100), prompt = text(input.prompt, 8000), timezone = text(input.timezone, 64);
    localParts(this.clock(), timezone);
    const cron = input.cron === undefined || input.cron === null || input.cron === '' ? null : text(input.cron, 120);
    const minutes = input.interval_minutes === undefined || input.interval_minutes === null ? null : Number(input.interval_minutes);
    if ((cron === null) === (minutes === null)) fail(400, 'channel_schedule_recurrence_required');
    if (cron !== null) parseCron(cron);
    // At least five minutes apart: every run is a billable model conversation.
    if (minutes !== null && (!Number.isSafeInteger(minutes) || minutes < 5 || minutes > 31 * 24 * 60)) fail(400, 'channel_schedule_interval_invalid');
    return { name, prompt, timezone, cron, interval_ms: minutes === null ? null : minutes * minute };
  }
  private next(row: Row, after: number): number | null { return nextTime(timing(row), after); }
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
    return { id: row.id, chat_id: row.chat_id, kind: row.kind, name: row.name, prompt: this.prompt(row), timezone: row.timezone, cron: row.cron,
      interval_minutes: row.interval_ms ? row.interval_ms / minute : null, state: row.state, reason: row.reason, revision: row.revision,
      next_at: row.state === 'active' ? row.next_at : null, future: row.state === 'active' ? previewTimes(timing(row), this.clock(), 3) : [],
      runs: runs.map(r => ({ id: r.id, trigger: r.trigger, scheduled_at: r.scheduled_at, state: r.state, error: r.error, created_at: r.created_at, updated_at: r.updated_at })),
      can_manage: manageable, created_at: row.created_at, updated_at: row.updated_at };
  }
  async list(actor: ActorContext, chatId: string): Promise<Json> {
    const chat = await this.host.employees.chat(chatId), manageable = await this.readable(actor, chat);
    return { can_manage: manageable, schedules: await this.views(await channelAll(this.store, "SELECT * FROM channel_schedules WHERE chat_id=? AND state<>'deleted' ORDER BY created_at,seq", chat.id), manageable) };
  }
  preview(input: Json): Json {
    fields(input, ['name', 'prompt', 'timezone', 'cron', 'interval_minutes']);
    const spec = this.spec({ name: 'preview', prompt: 'preview', ...input });
    return { future: previewTimes({ timezone: spec.timezone, start_at: this.clock(), ...(spec.cron ? { cron: spec.cron } : { interval_ms: spec.interval_ms! }) }, this.clock(), 5) };
  }
  async create(actor: ActorContext, chatId: string, input: Json): Promise<Json> {
    fields(input, ['name', 'prompt', 'timezone', 'cron', 'interval_minutes', 'enabled']);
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
    const inserted = (await channelRun(this.store, `INSERT INTO channel_schedules(id,chat_id,kind,owner_id,created_by,name,prompt,timezone,cron,interval_ms,start_at,state,reason,revision,next_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,1,?,?,?) ON CONFLICT(id) DO NOTHING`, id, chat.id, chat.chat_type === 'p2p' ? 'personal' : 'group', chat.chat_type === 'p2p' ? by : null,
      by, spec.name, this.store.secrets.seal({ prompt: spec.prompt }, 'channel-schedule:' + id), spec.timezone, spec.cron, spec.interval_ms, now,
      enabled ? 'active' : 'paused', enabled ? this.next(row, now) : null, now, now)).changes;
    if (inserted) this.store.audit(by, action, id, chat.id);
    return this.schedule(id);
  }
  async update(actor: ActorContext, id: string, input: Json): Promise<Json> {
    fields(input, ['expected_revision', 'name', 'prompt', 'timezone', 'cron', 'interval_minutes', 'enabled']);
    const old = await this.schedule(id), chat = await this.host.employees.chat(old.chat_id);
    if (input.expected_revision !== old.revision) fail(409, 'channel_schedule_revision_conflict');
    // Pausing is the one change a platform manager may make to someone else's timer.
    const pauseOnly = Object.keys(input).every(key => key === 'expected_revision' || key === 'enabled') && input.enabled === false;
    if (!(pauseOnly && this.platform(actor))) await this.manage(actor, chat);
    return { schedule: await this.view(await this.change(old, chat, actor.principal_id, input)) };
  }
  /** Changes a timer: a new spec (all of name, prompt, timezone and one recurrence), or only whether it runs. */
  private async change(old: Row, chat: Row, by: string, input: Json): Promise<Row> {
    const id = old.id, now = this.clock(), enabled = input.enabled === undefined ? old.state === 'active' : input.enabled === true;
    const spec = Object.keys(input).some(key => ['name', 'prompt', 'timezone', 'cron', 'interval_minutes'].includes(key)) ? this.spec(input) : undefined;
    // A new rhythm starts counting from this save; a resumed timer continues from now, never from missed occurrences.
    const row: Row = spec ? { ...old, ...spec, start_at: now } : old;
    const updated = await channelRun(this.store, `UPDATE channel_schedules SET name=?,prompt=?,timezone=?,cron=?,interval_ms=?,start_at=?,state=?,reason=?,revision=revision+1,next_at=?,updated_at=? WHERE id=? AND revision=? AND state<>'deleted' RETURNING *`,
      row.name, spec ? this.store.secrets.seal({ prompt: spec.prompt }, 'channel-schedule:' + id) : old.prompt, row.timezone, row.cron ?? null, row.interval_ms ?? null, row.start_at,
      enabled ? 'active' : 'paused', enabled ? null : old.state === 'active' ? 'user_paused' : old.reason, enabled ? this.next(row, now) : null, now, id, old.revision);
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
    fields(input, ['action', 'id', 'name', 'prompt', 'timezone', 'cron', 'interval_minutes']);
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
    // An update names only what changes; the rest is the timer's current spec, and a new recurrence replaces the old one.
    const current = this.render(old, [], true), recurrence = spec.cron !== undefined || spec.interval_minutes !== undefined;
    return { schedule: await this.view(await this.change(old, chat, by, { name: current.name, prompt: current.prompt, timezone: current.timezone,
      ...(recurrence ? {} : current.cron ? { cron: current.cron } : { interval_minutes: current.interval_minutes }), ...spec })) };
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
    fields(input, ['action', 'group_id', 'id', 'name', 'prompt', 'timezone', 'cron', 'interval_minutes']);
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
    // As in a conversation: the rest is the timer's current spec, and a new recurrence replaces the old one.
    const current = this.render(old, [], true), recurrence = spec.cron !== undefined || spec.interval_minutes !== undefined;
    return this.update(actor, old.id, { expected_revision: old.revision, name: current.name, prompt: current.prompt, timezone: current.timezone,
      ...(recurrence ? {} : current.cron ? { cron: current.cron } : { interval_minutes: current.interval_minutes }), ...spec });
  }
  /** Run once now, whatever the timer's rhythm; one run of a timer at a time. */
  async runNow(actor: ActorContext, id: string, input: Json): Promise<Json> {
    fields(input, []);
    const row = await this.schedule(id); await this.manage(actor, await this.host.employees.chat(row.chat_id));
    await engineInstance(this.store).start(this.store.pg);
    const run = await channelTransaction(this.store, async () => {
      const current = await channelGet(this.store, "SELECT revision FROM channel_schedules WHERE id=? AND state<>'deleted' FOR UPDATE", id);
      if (current?.revision !== row.revision) fail(409, 'channel_schedule_revision_conflict');
      if (await this.busy(id)) fail(409, 'channel_schedule_running');
      return this.claim(row, 'manual:' + randomId(), this.clock(), 'manual', actor.principal_id);
    });
    if (!run) return fail(409, 'channel_schedule_running');
    this.start(row, run);
    return { run: { id: run, state: 'running' }, schedule: await this.view(await this.schedule(id)) };
  }

  // --- Firing ----------------------------------------------------------------------------------------------------------
  /** Check on the same connection after locking the schedule, including work owned by other instances. */
  private async busy(id: string): Promise<boolean> {
    return this.running.has(id) || !!await channelGet(this.store, "SELECT 1 FROM channel_schedule_runs WHERE schedule_id=? AND state='running' LIMIT 1", id);
  }
  /** One run per logical occurrence: UNIQUE(schedule_id, logical_key) holds across restarts and concurrent workers. */
  private async claim(row: Row, key: string, at: number, trigger: 'timer' | 'manual', by: string | null, state = 'running', error: string | null = null): Promise<string | null> {
    const id = randomId(), now = this.clock();
    const result = await channelRun(this.store, `INSERT OR IGNORE INTO channel_schedule_runs(id,schedule_id,logical_key,trigger,scheduled_at,state,error,schedule_revision,started_by,created_at,updated_at,engine_owner)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, id, row.id, key, trigger, at, state, error, row.revision, by, now, now, state === 'running' ? engineInstance(this.store).id : null);
    return Number(result.changes) ? id : null;
  }
  async tick(): Promise<void> {
    if (this.stopped) return;
    const now = this.clock();
    for (const row of (await channelAll(this.store, "SELECT * FROM channel_schedules WHERE state='active' AND next_at IS NOT NULL AND next_at<=? ORDER BY next_at LIMIT 20", now))) {
      if (this.stopped) return;
      const due = row.next_at, late = now - due > grace, previous = this.running.has(row.id);
      // A group's live answer finishes first; the occurrence stays due until then (within the grace period).
      if (!late && !previous && row.kind === 'group' && this.host.chatBusy(row.chat_id)) continue;
      // Safe shutdown (#1463): no timer starts while paused; the occurrence stays due for the new version (within the grace).
      if (!late && !previous && safeShutdown.pausing) continue;
      await engineInstance(this.store).start(this.store.pg);
      const claimed = await channelTransaction(this.store, async () => {
        // The row lock makes one worker advance this occurrence; another one finds next_at moved on.
        if ((await channelGet(this.store, 'SELECT next_at FROM channel_schedules WHERE id=? AND state=? AND revision=? FOR UPDATE', row.id, 'active', row.revision))?.next_at !== due) return null;
        await channelRun(this.store, 'UPDATE channel_schedules SET next_at=?,updated_at=? WHERE id=?', this.next(row, now), now, row.id);
        const busy = await this.busy(row.id);
        const run = await this.claim(row, 'timer:' + due, due, 'timer', null, late || busy ? 'skipped' : 'running',
          late ? 'channel_schedule_missed' : busy ? 'channel_schedule_previous_run_active' : null);
        return late || busy ? null : run;
      });
      if (claimed) this.start(row, claimed);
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
  private start(row: Row, run: string): void {
    const work = this.execute(row, run).catch(async error => {
      if (this.stopped) return; // Shutdown: restart records the run as interrupted.
      const reason = code(error);
      // The failed run and a withdrawn timer's pause commit together: whoever sees the run failed sees the timer paused.
      await channelTransaction(this.store, async () => {
        await channelRun(this.store, "UPDATE channel_schedule_runs SET state='failed',error=?,updated_at=? WHERE id=? AND state='running'", reason, this.clock(), run);
        if (withdrawn(error)) await channelRun(this.store, "UPDATE channel_schedules SET state='paused',reason=?,next_at=NULL,revision=revision+1,updated_at=? WHERE id=? AND state='active' AND revision=?", reason, this.clock(), row.id, row.revision);
      });
      if (withdrawn(error)) return;
      // A passing fault fails only this run; the timer stays active. Only a timer run may move the plan: a manual run must not.
      if (transient(error)) {
        const failed = (await channelGet(this.store, 'SELECT trigger,schedule_revision FROM channel_schedule_runs WHERE id=?', run));
        if (failed?.trigger === 'timer') await this.retry(row, Number(failed.schedule_revision));
      }
      if (row.kind === 'group') await this.host.notifyGroupBackgroundFailure(String(row.chat_id), error, { source: 'schedule', sourceId: run, label: `定时任务「${row.name}」` });
    }).catch(error => console.error('[channel] schedule completion failed:', error))
      .finally(() => { if (this.running.get(row.id) === work) this.running.delete(row.id); });
    this.running.set(row.id, work);
  }
  /** Before the run, every tool call and the send: the timer still exists unchanged and the chat's authority still holds. */
  private async guard(id: string, run: string): Promise<void> {
    if (this.stopped) fail(409, 'channel_stopped');
    // The timer and the run in one query.
    const row = await channelGet(this.store, `SELECT s.*,r.id AS run_id,r.schedule_revision AS run_revision,r.state AS run_state
      FROM channel_schedules s LEFT JOIN channel_schedule_runs r ON r.id=? WHERE s.id=?`, run, id);
    if (!row || row.state === 'deleted' || row.run_id === null || row.run_revision !== row.revision) fail(409, 'channel_schedule_changed');
    if (row!.run_state !== 'running') fail(409, 'channel_schedule_run_inactive');
    const chat = await this.host.employees.chat(row!.chat_id);
    if (row!.kind === 'personal') { await this.owner(chat, row!.owner_id); return; }
    const binding = await this.host.serviceBindings.active(chat.id);
    if (!binding) fail(403, 'channel_service_binding_disabled');
    await this.host.serviceBindings.assertUsable(binding!);
  }
  private async finish(run: string, state: 'completed' | 'silent' | 'failed', error: string | null, outbox?: string): Promise<void> {
    await channelRun(this.store, 'UPDATE channel_schedule_runs SET state=?,error=?,outbox_id=?,updated_at=? WHERE id=? AND state=?', state, error, outbox ?? null, this.clock(), run, 'running');
  }
  /**
   * `check` reads the timer, the run and the chat's authority (before the run, before each group tool call and before
   * the send). Authorization of the owner's actor calls its guard synchronously: `guard` throws what the last check
   * found, and while a private run's assistant works the check repeats every second.
   */
  private async execute(row: Row, run: string): Promise<void> {
    let failure: unknown;
    const check = async () => { try { await this.guard(row.id, run); } catch (error) { failure ??= error; throw error; } };
    const guard = () => { if (this.stopped) fail(409, 'channel_stopped'); if (failure) throw failure; };
    await check();
    const chat = await this.host.employees.chat(row.chat_id), prompt = this.prompt(row);
    if (row.kind === 'personal') await this.personal(row, chat, run, prompt, guard, check);
    else await this.group(row, chat, run, prompt, check);
  }
  private frame(row: Row, prompt: string): string {
    return `本条由本会话的定时任务「${row.name}」在 ${new Date(this.clock()).toLocaleString('zh-CN', { timeZone: row.timezone })}（${row.timezone}）触发，不是新发来的消息。请在当前权限内先完成全部数据收集与核对，再一次性给出完整最终结果（直接回复文本或通过 set_feishu_card 暂存单张卡片），不要输出“开始整理 / 先拉取数据 / 正在执行”等过程播报，也不要分多条发送；如果任务说明允许在没有需要报告的内容时保持安静，而且确实没有，请调用 stay_silent 结束，不要回复任何文字。\n\n${prompt}`;
  }
  /** The owner's management assistant in a conversation of this timer, under the owner's current authority only. */
  private async personal(row: Row, chat: Row, run: string, prompt: string, guard: () => void, check: () => Promise<void>): Promise<void> {
    const confined = Boolean(this.host.applicationTenant(chat));
    // A lapsed GitHub proof of the owner is checked before their authority is read (#846).
    await this.host.renewal([row.owner_id], { confined });
    const owner = await this.owner(chat, row.owner_id);
    let actor = restrictActor(this.host.personalActor(owner.principal_id, chat, 'api'), guard), management = this.host.management;
    // Through an organization's app a super administrator's grants come from the member cache: reconcile them once first.
    if (confined && !management.service.projects(actor).length && !await this.host.proofLapsed(owner.principal_id, { confined: true })) {
      await this.host.syncPrincipalFromCache(owner.principal_id);
      actor = restrictActor(this.host.personalActor(owner.principal_id, chat, 'api'), guard);
    }
    let conversation = row.conversation_id as string | null;
    if (!conversation || !(await this.store.pg.sql`SELECT 1 FROM management_conversations WHERE id=${conversation} AND principal_id=${actor.principal_id}`).length) {
      conversation = String(((await management.create(actor, { scope: this.host.personalScope(actor) })).conversation as Json).id);
      await channelRun(this.store, 'UPDATE channel_schedules SET conversation_id=? WHERE id=?', conversation, row.id);
    }
    const sent = await management.send(actor, conversation, { content: this.frame(row, prompt), source_message: 'schedule:' + run }, { timer: true });
    await channelRun(this.store, 'UPDATE channel_schedule_runs SET message_id=? WHERE id=?', String(sent.id), run);
    const refresh = setInterval(() => { void check().catch(() => {}); }, 1000); refresh.unref();
    try { await management.active.get(String(sent.id))?.work; } finally { clearInterval(refresh); }
    await check();
    const message = (await readMessage(this.store, String(sent.id)))!;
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
    const outbox = stagedCard && !reply.silent
      ? await this.host.postCard(chat, stagedCard, 'channel-schedule:' + run, 'schedule:' + run, protection,
          { kind: 'personal', id: actor.principal_id, fence: await this.host.personalCardFence(chat, actor.principal_id) }, { footerNote: `定时任务「${row.name}」` })
      : await this.host.post(chat, `定时任务「${row.name}」\n\n${replyText}`, 'channel-schedule:' + run, 'schedule:' + run, protection);
    await this.finish(run, message.state === 'completed' ? 'completed' : 'failed', message.state === 'completed' ? null : error ? JSON.parse(String(error.data)).error : message.state, outbox);
  }
  /** One turn of the group's bound service role, with the group's scope and permissions; the group's live answers wait. */
  private async group(row: Row, chat: Row, run: string, prompt: string, guard: () => Promise<void>): Promise<void> {
    const binding = await this.host.serviceBindings.active(chat.id);
    if (!binding) return fail(403, 'channel_service_binding_disabled');
    const protection = (turn: string, fence: string) => ({ kind: 'channel_schedule', schedule_id: row.id, run_id: run, chat_id: chat.id, binding_id: binding.id,
      binding_revision: binding.revision, turn_id: turn, source_fence: fence });
    // Timer turns deliver only their final result without mid-turn progress messages (#1367). The group runs on
    // its grantors' authority: lapsed GitHub proofs are checked first (#846), while the run already holds the chat, so a message
    // arriving meanwhile waits for it instead of taking the chat from the timer.
    const result = await this.host.exclusive(chat.id, async () => {
      await this.host.renewal((await this.host.serviceBindings.grants(binding)).map(g => String(g.grantor_id)));
      return this.host.serviceSessions.run({ chat, binding, source_message: 'schedule:' + run,
        request: this.frame(row, prompt), allowSilence: true, schedule: { name: row.name, guard } });
    });
    await channelRun(this.store, 'UPDATE channel_schedule_runs SET turn_id=? WHERE id=?', result.id, run);
    this.host.clearGroupFailureCooldown(String(chat.id));
    try {
      await guard();
      await channelTransaction(this.store, async () => {
        let outbox: string | undefined;
        if (result.silent || (!result.message.trim() && !result.card)) { await this.finish(run, 'silent', null); }
        else if (result.card) {
          outbox = await this.host.postCard(chat, result.card, 'channel-schedule:' + run, 'schedule:' + run, protection(result.id, result.fence),
            { kind: 'group', id: binding.id, fence: result.fence }, { footerNote: `定时任务「${row.name}」` });
          await this.finish(run, 'completed', null, outbox);
        }
        else {
          outbox = await this.host.post(chat, `定时任务「${row.name}」\n\n${result.message}`, 'channel-schedule:' + run, 'schedule:' + run, protection(result.id, result.fence));
          await this.finish(run, 'completed', null, outbox);
        }
        await this.host.turnMessages.complete(result.id,outbox);
      });
    } catch(error) { await this.host.turnMessages.release(result.id);throw error; }
  }

  // --- Checks for other paths ------------------------------------------------------------------------------------------
  /** Sending a timer's result: the timer still exists and the chat's authority is unchanged since the run. */
  async guardDelivery(protection: Json): Promise<void> {
    const row = (await channelGet(this.store, 'SELECT * FROM channel_schedules WHERE id=?', String(protection.schedule_id)));
    if (!row || row.state === 'deleted') fail(409, 'channel_schedule_changed');
    const chat = await this.host.employees.chat(String(protection.chat_id));
    if (row!.chat_id !== chat.id) fail(409, 'channel_schedule_changed');
    if (row!.kind === 'personal') {
      await this.owner(chat, String(protection.principal_id));
      if (revision(this.store, String(protection.principal_id)) !== protection.authorization_revision) fail(409, 'authorization_changed');
      // Keep turn-state validation for any pre-upgrade legacy stage row still draining from channel_outbox.
      if (protection.stage) await this.host.managementTurnLive(String(protection.management_message));
      return;
    }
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
