import type { Row, Store } from '../storage/database.js';
import type { Json } from '../core/security.js';
import type { ChannelEvent } from './types.js';
import { chatContextBytes, requestBytes } from '../agent/tool-context.js';
import { HttpError } from '../core/security.js';
import { messageRelationFields } from './reply-target.js';
import { channelAll, channelGet, channelRun, channelTransaction, notifyChannelWork } from './repo.js';
import { engineInstance } from '../tasks/repo/claims.js';

// What the model is told about messages merged into its turn (#458). The platform gives facts about each message; whether a
// message concerns the assistant, and whether it needs an answer, is the model's own judgement.
const recovered = ' Never repeat a write merely because a message is recovered; inspect its existing receipts first.';
export const groupTurnMessageInstructions = ' Messages that arrive in this group while you work are added before your next step as a user message marked incoming_during_turn.'
  + ' They are not necessarily addressed to you: people also talk to each other. Judge each one yourself from its sender, its mentions, whether it replies in the thread of your request, and its content.'
  + ' Take in what continues the current request (an addition, correction or cancellation, which may change your next tools), answer what is clearly asked of you, and leave other conversation as background: do not answer it, and do not mention it in your reply, not even to say that you are not answering it.'
  + ' is_direct_mention is the only verified mention of you. group_setting_invites_reply tells whether, in this group\'s working mode, that message would have started a reply on its own: a hint, not an obligation.'
  + ' Each merged message carries its message_id and, when present, parent_id / reply_to_message_id, root_id, and thread_id; when its meaning depends on the message it replies to, read that message with read_conversation_message.'
  + ' When one answer covers several people, make clear whom each part is for. You never need to wait for further messages.'
  + ' Additional scheduled timers of this group that become due while you work may also arrive inside incoming_during_turn under scheduled_timers.'
  + ' Each item in scheduled_timers is an independent scheduled task of this group (not a chat message from a member): complete each one within list_projects and your current permissions, and you may use send_message to deliver each timer\'s completed result as its own separate Feishu message (clearly identifying the timer topic) rather than merging unrelated timers into one message.' + recovered;
/** Mid-turn merge guidance for isolated group scheduled timer turns (#537): human chat messages stay queued for the main session, while co-firing timers still merge under scheduled_timers. */
export const groupScheduledTurnMessageInstructions = ' Additional scheduled timers of this group that become due while you work may arrive before your next step as a user message marked incoming_during_turn under scheduled_timers.'
  + ' Each item in scheduled_timers is an independent scheduled task of this group (not a chat message from a member): complete each one within list_projects and your current permissions, and you may use send_message to deliver each timer\'s completed result as its own separate Feishu message (clearly identifying the timer topic) rather than merging unrelated timers into one message.' + recovered;
// Whether a group message asks for something, in the working mode that answers questions (#534). A question mark anywhere
// outside a link or code counts, not only at its end: "这个怎么弄？谢谢" is the same question. People also ask without one
// ("这个怎么办", "报错了，帮我看下"), so a narrow set of interrogatives and requests for help counts too. Statements,
// acknowledgements, problem reports and links ("今天天气不错", "收到", "好的", "报错了", "我还以为他走了呢",
// "文档在 https://example.com/?tab=readme 里") stay out: this mode answers questions, not every message.
const plain = (text: string): string => text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ')
  .replace(/(?:https?:\/\/|www\.)[^\s<>"'`，。；！？、]+/gi, ' ')
  // A host name in running text ("example.com/docs?x=1") is a link too, so the "?" in it is not a question.
  .replace(/(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>"'`，。；！？、]*/gi, ' ');
const QUESTION = /[?？]/;
// "哪" only as a question word (哪里/哪个/哪些…), never the bare character in "哪怕"; "吗" only as the sentence particle, so
// "吗啡" is a statement. Symptom words alone ("报错了") are not requests either. "无论如何"/"不管怎么样"/"这就是为什么" are
// concessions or explanations, not questions, and "我看下日志" is the sender's own next step: a request needs a second person ("帮我看下") or no subject
// at all ("看下这个报错"), so a 我 right before the verb rules it out.
const ASKS = /(?:(?<!无论|不管|不论)(?:怎么|如何)|(?<!这就是)为什么|为何|为啥|咋|哪里|哪儿|哪个|哪些|哪种|是否|有没有|能不能|可不可以|可以吗|行吗|对吗|是不是|求助|请教|请问|帮忙|帮我|帮看|(?<!我)(?:看一下|看下)|查一下|确认一下)/;
const PARTICLE = /吗[。！!…]*$/;
export const asksForHelp = (content: string): boolean => { const text = plain(content.trim()); return QUESTION.test(text) || ASKS.test(text) || PARTICLE.test(text); };
// The group's participation setting, stated to the model so it knows when it is expected to speak (its working mode).
const workingModes: Record<string, string> = {
  mentions: ' Working mode of this group: you answer only when someone @-mentions you. Messages without an @ are people talking among themselves unless one clearly continues the request you are working on (for example the requester adding to, correcting or cancelling it). You still see them so you can follow the conversation, but otherwise do not answer them, and do not mention them in your reply, not even to say that you are leaving them alone.',
  questions: ' Working mode of this group: besides messages that @-mention you, you see group messages that ask someone for something without an @ — a question mark, an interrogative, or a request for help. Most of those are meant for other people: answer one only when you can genuinely help, otherwise stay silent.',
  all: ' Working mode of this group: you see every message, without an @. Most of them are people talking to each other: answer only when someone addresses you or a reply is genuinely helpful, otherwise stay silent.',
};
export const groupWorkingMode = (participation: unknown): string => workingModes[String(participation)] ?? workingModes.mentions!;
export const privateTurnMessageInstructions = ' Messages the person sends while you work are added before your next step as a user message marked incoming_during_turn.'
  + ' In this private chat they come from the person you serve and are addressed to you: take them in (an addition, correction or cancellation may change your next tools) and answer them together with the request.'
  + ' Each merged message carries its message_id and, when present, parent_id / reply_to_message_id, root_id, and thread_id; when its meaning depends on the message it replies to, read that message with read_message_text. You never need to wait for further messages.' + recovered;
// A private message is always addressed to the assistant, even without an @. Prefer normalized mention targets (#460).
export const directMention = (event: ChannelEvent): boolean => event.mentions?.some(mention => mention.is_self) ?? (event.chat_type === 'group' && !!event.addressed);
// In a private chat every message is for the assistant; in a group only a verified mention of it is.
const addressed = (event: ChannelEvent): boolean => event.chat_type !== 'group' || directMention(event);
const thread = (event: ChannelEvent): string => event.thread_id || event.root_id || '';

/** A group scheduled timer run merged into an active compatible group turn (#379). */
export interface TurnScheduleItem {
  run_id: string;
  schedule_id: string;
  name: string;
  prompt: string;
  timezone: string;
  scheduled_at: number;
  trigger: 'timer' | 'manual';
  recovered?: boolean;
}
/** A batch for the next model step. `direct` is true when a merged message is certainly for the assistant (see `addressed`). */
export interface IncomingBatch { content: Json; direct: boolean }
/** Transport hook shared by the group and management model loops. */
export interface TurnMessages {
  take(maxBytes?: number): IncomingBatch | undefined;
  /** Messages and scheduled timers presented to the model so far in this turn; each allows one more staged message. */
  injected(): number;
  pause(): void;
  resume(): void;
  /** Ends admission; settles once what the turn recorded is written. */
  finish(): Promise<void>;
  check(): void;
  seal(): void;
  release(): Promise<void>;
  refresh?(): Promise<void>;
  /** Settles once the waiting messages and schedules read so far are merged and verified: a step that can wait takes them in receipt order. */
  ready?(): Promise<void>;
}
export interface TurnMessageSource {
  /** Whether the chat's participation setting would answer this message on its own; such messages get their own turn if unseen. */
  needsReply: (event: ChannelEvent) => boolean;
  /** The checks of a message's source that need no query (the connection and chat as last read), before each model step. */
  guard: (source: Row, event: ChannelEvent) => void;
  /**
   * The checks that read the database (the message as stored, the sender's authority). A message is taken in only after
   * they passed; they run again in the background at each step, and what they find applies from the next step on.
   */
  verify?: (source: Row, event: ChannelEvent) => Promise<void>;
  /** Best known display name of the sender, from the member name cache; read with each verification. */
  senderName?: (event: ChannelEvent) => string | undefined | Promise<string | undefined>;
  /** The message that started this turn, when it was started by one. */
  request?: ChannelEvent;
  /** Whether this turn merges arriving human chat messages (default true; false for isolated ephemeral timers and read-only event subscriptions so human messages wait for the main persistent group session). */
  acceptMessages?: boolean;
  /** Whether this turn accepts merged group scheduled timers (false for read-only eventSubscription, taskResult, and private chats). */
  acceptSchedules?: boolean;
  /** Captures due or pending-dispatch group schedules waiting for this chat when admission opens or resumes. */
  captureSchedules?: (chatId: string, turnId: string) => Promise<TurnScheduleItem[]>;
  /** Re-verifies that a merged schedule run and chat authority are still live before injecting it. */
  verifySchedule?: (item: TurnScheduleItem) => Promise<void>;
  /** Loads merged schedule inputs already persisted on this turn (e.g. across a maintenance pause). */
  loadSchedules?: (turnId: string) => Promise<Array<{ item: TurnScheduleItem; state: string }>>;
}

// Identity commands keep their transport semantics even while an assistant is working.
const isIdentityCommandText = (raw: string): boolean => {
  const content = raw.trim();
  if (/^(?:绑定|重新绑定|重新认证|解绑|身份|\/bind|\/reauth|\/unbind|\/identity)$/i.test(content)) return true;
  if (/^(?:\/bind|\/reauth)\s+\S/i.test(content)) return true;
  return /^(?:绑定|重新绑定|重新认证)\s+[A-Za-z0-9\-－—_\s]+$/i.test(content);
};
export const assistantMessage = (event: ChannelEvent, received = Date.now()): boolean => event.kind === 'message' && event.sender_type === 'user' &&
  Math.abs(received - event.created_at) <= 300_000 && !isIdentityCommandText(event.command_text ?? event.content);

export class ChannelTurnMessages {
  private readonly active = new Map<string, {
    turn: string;
    acceptsMessages: boolean;
    acceptsSchedules: boolean;
    merge: (source: Row, reply: boolean) => boolean;
    mergeSchedule: (item: TurnScheduleItem) => boolean;
    settle: () => Promise<void>;
  }>();
  constructor(readonly store: Store, readonly clock = () => Date.now()) {}
  /** At start, before any turn runs. */
  async recover(): Promise<void> {
    const store = this.store;
    // Resolve unfinished pre-upgrade sources so they also stay out of another turn's history prompt.
    for (const row of (await channelAll(store, "SELECT * FROM channel_inbox WHERE chat_ref IS NULL AND state IN ('queued','running','submitted')"))) {
      const event = this.event(row), chat = (await channelGet(store, 'SELECT id FROM channel_chats WHERE provider=? AND app_id=? AND installation_tenant=? AND chat_id=?', event.provider, event.app_id, event.installation_tenant, event.chat_id));
      if (chat) await channelRun(store, 'UPDATE channel_inbox SET chat_ref=? WHERE id=?', chat.id, row.id);
    }
    // No model turn survives a process restart. A persisted final outbox already owns delivery; everything else is recoverable.
    // A turn paused for an update (#1463) is the exception: it continues and answers what it took in.
    const turns = (await channelAll(store, `SELECT DISTINCT m.turn_id,(t.state='paused') AS paused FROM channel_turn_inputs m
      LEFT JOIN channel_service_turns t ON t.id=m.turn_id WHERE m.state IN ('pending','injected')`));
    // Management turns are messages too: one paused for an update is kept as well.
    const managementPaused = new Set(turns.length ? (await store.pg.sql`SELECT id FROM management_messages
      WHERE id=ANY(${turns.map(row => String(row.turn_id))}::text[]) AND state='paused'`).map(row => String(row.id)) : []);
    for (const row of turns) if (!row.paused && !managementPaused.has(String(row.turn_id))) await this.release(row.turn_id);
    // Release merged group schedule runs from turns that were interrupted on restart (keep maintenance-paused turns intact).
    const scheduleTurns = await channelAll(store, `SELECT DISTINCT s.turn_id,(t.state='paused') AS paused FROM channel_turn_schedule_inputs s
      LEFT JOIN channel_service_turns t ON t.id=s.turn_id WHERE s.state IN ('pending','injected')`);
    for (const row of scheduleTurns) if (!row.paused) await this.release(String(row.turn_id));
  }
  event(source: Row): ChannelEvent { return this.store.secrets.open(source.payload, 'channel-event:' + source.id) as unknown as ChannelEvent; }
  merge(chat: string, source: Row, reply: boolean): boolean { return this.active.get(chat)?.merge(source, reply) ?? false; }
  /** Whether a turn of `chat` takes human chat messages in now (open, not sealed or paused, and accepting messages). */
  accepting(chat: string): boolean { return this.active.get(chat)?.acceptsMessages === true; }
  /** Whether a turn of `chat` is open and compatible with merging group scheduled timers. */
  acceptingSchedules(chat: string): boolean { return this.active.get(chat)?.acceptsSchedules === true; }
  /** Merges as `merge` does and resolves once the merge is recorded, so a receipt that says `merged` matches the inbox row. */
  async mergeRecorded(chat: string, source: Row, reply: boolean): Promise<boolean> {
    const turn = this.active.get(chat);
    if (!turn?.merge(source, reply)) return false;
    await turn.settle();
    return true;
  }
  /** Merges a claimed group schedule run into an open compatible turn and resolves with the turn id once persisted, or null. */
  async mergeScheduleRecorded(chat: string, item: TurnScheduleItem): Promise<string | null> {
    const turn = this.active.get(chat);
    if (!turn?.acceptsSchedules || !turn.mergeSchedule(item)) return null;
    await turn.settle();
    return turn.turn;
  }
  /**
   * Start listening before the first model await, including already accepted messages waiting for this chat. The model
   * loop reads and changes a turn's inputs synchronously: the turn keeps them in memory and writes each change in order
   * behind it (`persist`); finish and release settle once everything is written. Opening reads what the turn recorded and
   * the chat's waiting messages; later waiting messages are read in the background (`capture`) for the next step.
   */
  async open(chat: Row, turn: string, conversation: string, source: string, options: TurnMessageSource): Promise<TurnMessages> {
    const { needsReply, guard, verify, senderName, request, acceptMessages = true, acceptSchedules = false, captureSchedules, verifySchedule, loadSchedules } = options;
    let sealed = false, paused = false, written: Promise<unknown> = Promise.resolve();
    // Each write is its own transaction, never part of whatever transaction the change was decided in.
    const persist = (write: () => Promise<unknown>) => {
      written = written.then(() => this.store.pg.outside(write)).catch(error => console.error('[channels] turn input not recorded for ' + turn + ':', error));
    };
    // A resumed turn starts from what it recorded; a new one from nothing.
    const inputs = new Map<string, { row: Row; state: string; injected?: number }>((await channelAll(this.store, `SELECT i.*,m.needs_reply,m.state input_state FROM channel_turn_inputs m
      JOIN channel_inbox i ON i.id=m.source_event WHERE m.turn_id=? ORDER BY i.created_at,i.seq`, turn)).map(row => [String(row.id), { row, state: String(row.input_state) }]));
    const scheduleInputs = new Map<string, { item: TurnScheduleItem; state: string; created_at: number }>();
    if (acceptSchedules && loadSchedules) {
      for (const loaded of await loadSchedules(turn)) {
        scheduleInputs.set(loaded.item.run_id, { item: loaded.item, state: loaded.state, created_at: loaded.item.scheduled_at });
      }
    }
    const rows = (state: string) => [...inputs.values()].filter(input => input.state === state).map(input => input.row)
      .sort((a, b) => Number(a.created_at) - Number(b.created_at));
    const scheduleRows = (state: string) => [...scheduleInputs.values()].filter(entry => entry.state === state)
      .sort((a, b) => a.created_at - b.created_at || a.item.run_id.localeCompare(b.item.run_id))
      .map(entry => entry.item);
    // What the last verification of each input found (null: passed), and its sender's name then.
    const verdicts = new Map<string, unknown>(), names = new Map<string, string | undefined>();
    const scheduleVerdicts = new Map<string, unknown>();
    const verifyRows = (targets: Row[]): Promise<void> => Promise.all(targets.map(async row => {
      const event = this.event(row);
      try { await verify?.(row, event); verdicts.set(String(row.id), null); } catch (error) { verdicts.set(String(row.id), error); }
      try { names.set(String(row.id), await senderName?.(event)); } catch { /* A name is display data only. */ }
    })).then(() => {});
    const verifyScheduleItems = (targets: TurnScheduleItem[]): Promise<void> => Promise.all(targets.map(async item => {
      try { await verifySchedule?.(item); scheduleVerdicts.set(item.run_id, null); } catch (error) { scheduleVerdicts.set(item.run_id, error); }
    })).then(() => {});
    let verifying: Promise<void> | undefined;
    const reverify = (): Promise<void> => verifying ??= Promise.all([
      verifyRows([...rows('pending'), ...rows('injected')]),
      verifyScheduleItems([...scheduleRows('pending'), ...scheduleRows('injected')]),
    ]).then(() => {}).finally(() => { verifying = undefined; });
    const available = (row: Row): boolean => {
      try {
        guard(row, this.event(row));
        const verdict = verdicts.get(String(row.id));
        if (verdict) throw verdict;
        return true;
      }
      catch (error) {
        // A supplemental message can change without revoking the authority of the turn's initiating source.
        if (!(error instanceof HttpError) || !['channel_source_message_unavailable','channel_source_message_changed'].includes(error.code)) throw error;
        inputs.get(String(row.id))!.state = 'changed';
        persist(async () => {
          await channelRun(this.store, "UPDATE channel_turn_inputs SET state='changed' WHERE turn_id=? AND source_event=?",turn,row.id);
          await channelRun(this.store, "UPDATE channel_inbox SET state='completed' WHERE id=? AND state='merged'",row.id);
        });
        return false;
      }
    };
    const availableSchedule = (item: TurnScheduleItem): boolean => {
      const verdict = scheduleVerdicts.get(item.run_id);
      if (!verdict) return true;
      if (verdict instanceof HttpError && verdict.code === 'channel_schedule_run_inactive') {
        scheduleInputs.get(item.run_id)!.state = 'released';
        persist(() => channelRun(this.store, "UPDATE channel_turn_schedule_inputs SET state='released' WHERE turn_id=? AND run_id=?", turn, item.run_id));
        return false;
      }
      throw verdict;
    };
    const check = () => {
      for (const row of rows('injected')) available(row);
      for (const item of scheduleRows('injected')) availableSchedule(item);
    };
    const seal = () => { sealed = true; if (this.active.get(chat.id)?.turn === turn) this.active.delete(chat.id); };
    // Settles once every change so far is written and every message/schedule merged so far is verified.
    let merged: Promise<void> = Promise.resolve();
    const settle = () => Promise.all([written, merged]).then(() => {});
    const finish = () => {
      seal();
      // A final answer ends model admission, even while cleanup or platform delivery is still pending.
      const pending = rows('pending');
      for (const row of pending) inputs.get(String(row.id))!.state = 'released';
      const pendingSchedules = scheduleRows('pending');
      for (const item of pendingSchedules) scheduleInputs.get(item.run_id)!.state = 'released';
      if (pending.length || pendingSchedules.length) {
        persist(() => channelTransaction(this.store, async () => {
          for (const row of pending) await this.returnInput(turn, row);
          for (const item of pendingSchedules) await this.returnScheduleInput(turn, item.run_id, false);
        }));
      }
      return settle();
    };
    const merge = (row: Row, reply: boolean): boolean => {
      if (!acceptMessages || sealed || paused || row.id === source) return false;
      const event = this.event(row);
      if (!assistantMessage(event,row.created_at) || event.chat_id !== chat.chat_id || event.app_id !== chat.app_id || event.installation_tenant !== chat.installation_tenant) return false;
      if (inputs.has(String(row.id))) return true;
      const input = { ...row, needs_reply: reply ? 1 : 0 };
      inputs.set(String(row.id), { row: input, state: 'pending' });
      merged = Promise.all([merged, verifyRows([input])]).then(() => {});
      const at = this.clock();
      persist(() => channelTransaction(this.store, async () => {
        const inserted = await channelRun(this.store, "INSERT OR IGNORE INTO channel_turn_inputs(turn_id,source_event,chat_id,needs_reply,state,created_at) VALUES(?,?,?,?,'pending',?)", turn, row.id, chat.id, reply ? 1 : 0, at);
        if (inserted.changes) await channelRun(this.store, "UPDATE channel_inbox SET state='merged',conversation_id=?,message_id=?,context_revision=? WHERE id=?", conversation, turn, chat.context_revision, row.id);
      }));
      return true;
    };
    const mergeSchedule = (item: TurnScheduleItem): boolean => {
      if (!acceptSchedules || sealed || paused || source === 'schedule:' + item.run_id) return false;
      if (scheduleInputs.has(item.run_id)) return true;
      const at = this.clock();
      scheduleInputs.set(item.run_id, { item, state: 'pending', created_at: item.scheduled_at || at });
      merged = Promise.all([merged, verifyScheduleItems([item])]).then(() => {});
      const owner = engineInstance(this.store).id;
      persist(() => channelTransaction(this.store, async () => {
        const locked = await channelGet(this.store, "SELECT state,turn_id FROM channel_schedule_runs WHERE id=? FOR UPDATE", item.run_id);
        if (!locked || locked.state !== 'running' || (locked.turn_id !== null && String(locked.turn_id) !== turn)) {
          scheduleInputs.delete(item.run_id);
          return;
        }
        const inserted = await channelRun(
          this.store,
          "INSERT OR IGNORE INTO channel_turn_schedule_inputs(turn_id,run_id,schedule_id,chat_id,state,created_at) VALUES(?,?,?,?,'pending',?)",
          turn,
          item.run_id,
          item.schedule_id,
          chat.id,
          at,
        );
        if (inserted.changes) {
          await channelRun(
            this.store,
            "UPDATE channel_schedule_runs SET turn_id=?, pending_dispatch=0, engine_owner=?, updated_at=? WHERE id=? AND state='running'",
            turn,
            owner,
            at,
            item.run_id,
          );
        }
      }));
      return true;
    };
    // Reopening admission also reads the messages and schedules that queued while it was closed, before later ones merge past them.
    const resume = () => { if (!sealed) { paused = false; this.active.set(chat.id,{turn,acceptsMessages:acceptMessages,acceptsSchedules:acceptSchedules,merge,mergeSchedule,settle}); void capture(); } };
    // A live message joins through merge (accept, the tick); this finds the ones no merge reached (queued before the turn
    // opened or while it was paused). One read at a time; the model loop takes what it found at its next step.
    let capturing: Promise<void> | undefined;
    const capture = (): Promise<void> => capturing ??= (async () => {
      if (acceptMessages) {
        const found = await channelAll(this.store, "SELECT * FROM channel_inbox WHERE chat_ref=? AND state='queued' ORDER BY created_at,seq", chat.id);
        for (const row of found) merge(row, needsReply(this.event(row)));
      }
      if (acceptSchedules && captureSchedules && !sealed && !paused) {
        const captured = await captureSchedules(String(chat.id), turn);
        if (captured.length) {
          if (sealed) {
            persist(() => channelTransaction(this.store, async () => {
              for (const item of captured) await this.returnScheduleInput(turn, item.run_id, false);
            }));
          } else {
            const added: TurnScheduleItem[] = [];
            for (const item of captured) {
              if (source === 'schedule:' + item.run_id || scheduleInputs.has(item.run_id)) continue;
              scheduleInputs.set(item.run_id, { item, state: 'pending', created_at: item.scheduled_at || this.clock() });
              added.push(item);
            }
            if (added.length) await verifyScheduleItems(added);
          }
        }
      }
      await reverify();
    })().catch(error => console.error('[channels] waiting messages not read for ' + turn + ':', error))
      .finally(() => { capturing = undefined; });
    // Facts only: who sent it, whether it is the requester, whether it verifiably mentions the assistant and where it was posted.
    const describe = (row: Row, event: ChannelEvent): Json => {
      const name = names.get(String(row.id)), group = event.chat_type === 'group';
      const inThread = !!request && (event.root_id === request.message_id || event.parent_id === request.message_id || !!thread(request) && thread(event) === thread(request));
      return { message_id: event.message_id, sender_id: event.actor_id, ...(name ? { sender_name: name } : {}),
        ...(request ? { same_sender_as_request: event.actor_id === request.actor_id && event.actor_tenant === request.actor_tenant } : {}),
        ...(group ? { is_direct_mention: directMention(event), mentions: event.mentions ?? [], group_setting_invites_reply: !!row.needs_reply } : {}),
        ...messageRelationFields(event),
        ...(inThread ? { in_request_thread: true } : {}),
        created_at: event.created_at, content: event.content.slice(0, 14000),
        ...(event.content.length > 14000 ? { truncated: true, notice: 'Use read_message_text to read the rest of this message.' } : {}) };
    };
    const describeSchedule = (item: TurnScheduleItem): Json => ({
      kind: 'scheduled_timer',
      schedule_id: item.schedule_id,
      run_id: item.run_id,
      name: item.name,
      trigger: item.trigger,
      timezone: item.timezone,
      scheduled_at: item.scheduled_at,
      triggered_at: `${new Date(item.scheduled_at).toLocaleString('en-US', { timeZone: item.timezone })} (${item.timezone})`,
      prompt: item.prompt,
      ...(item.recovered ? {
        recovered: true,
        recovery_notice: 'This timer run was previously merged into an interrupted turn; inspect existing messages and write receipts before repeating any writes.',
      } : {}),
    });
    // Opening reads the waiting messages and schedules and verifies every input, the recorded ones of a resumed turn included.
    resume(); await capture();
    return { check, seal, finish, resume,
      ready: async () => { await capturing; await merged; },
      refresh: async () => {
        for (const input of inputs.values()) if (input.state === 'injected') input.state = 'pending';
        for (const entry of scheduleInputs.values()) if (entry.state === 'injected') entry.state = 'pending';
        persist(() => channelTransaction(this.store, async () => {
          await channelRun(this.store, "UPDATE channel_turn_inputs SET state='pending' WHERE turn_id=? AND state='injected'",turn);
          if (acceptSchedules) await channelRun(this.store, "UPDATE channel_turn_schedule_inputs SET state='pending' WHERE turn_id=? AND state='injected'", turn);
        }));
        resume();
        // The source changed (an edit or a recall): the restarted attempt takes inputs only after a verification that read
        // them since, never on a verdict found before the change. A verification already running may predate it.
        await verifying; await Promise.all([verifyRows(rows('pending')), verifyScheduleItems(scheduleRows('pending'))]);
      },
      pause: () => { paused = true; if (this.active.get(chat.id)?.turn === turn) this.active.delete(chat.id); },
      injected: () => [...inputs.values()].filter(input => input.state === 'injected' || input.state === 'answered').length
        + [...scheduleInputs.values()].filter(entry => entry.state === 'injected' || entry.state === 'answered').length,
      release: () => {
        seal();
        for (const input of inputs.values()) if (input.state === 'pending' || input.state === 'injected') input.state = 'released';
        for (const entry of scheduleInputs.values()) if (entry.state === 'pending' || entry.state === 'injected') entry.state = 'released';
        persist(() => this.release(turn));
        return settle();
      }, take: (maxBytes = chatContextBytes) => {
      if (sealed || paused) return;
      check();
      void capture();
      const pending = rows('pending').filter(row => verdicts.has(String(row.id)));
      const pendingSchedules = scheduleRows('pending').filter(item => scheduleVerdicts.has(item.run_id));
      if (!pending.length && !pendingSchedules.length) return;
      const messages: Json[] = [];
      const scheduledTimers: Json[] = [];
      const makeContent = (): Json => {
        const notice = !scheduledTimers.length
          ? (chat.chat_type === 'group'
            ? 'Messages that arrived while you were working, oldest first. They are not necessarily addressed to you: decide for each whether it concerns you.'
            : 'Messages the person sent while you were working, oldest first.')
          : !messages.length
            ? 'Additional scheduled timers of this group became due while you were working, oldest first. Each item in scheduled_timers is an independent scheduled task (not a chat message from a member): complete each timer task within list_projects and your current permissions. You may use send_message to deliver each timer\'s completed result as its own separate Feishu message (clearly naming the timer topic in each message) rather than combining unrelated timers into one message. Never send opening announcements or empty progress chatter such as "starting" or "still working". Use your final reply for the last result (or a single staged set_feishu_card), or call stay_silent when available if all needed messages have already been sent via send_message or nothing remains to report.'
            : 'Group messages and due group scheduled timers that arrived while you were working, oldest first. Judge each group message yourself from its sender and mentions. Each item in scheduled_timers is an independent scheduled task of this group: complete each timer task within list_projects and your current permissions, and you may use send_message to deliver separate completed result messages for independent timers (clearly naming each timer topic) instead of forcing unrelated outputs into one Feishu message. Never send empty progress chatter. If all needed results have already been sent via send_message (or nothing remains to report) and no direct mention requires a final reply, call stay_silent when available.';
        return {
          incoming_during_turn: true,
          notice,
          ...(messages.length ? { messages } : {}),
          ...(scheduledTimers.length ? { scheduled_timers: scheduledTimers } : {}),
        };
      };
      let direct = false;
      for (const row of pending) {
        if (!available(row)) continue;
        const event = this.event(row);
        messages.push(describe(row, event));
        // This is the existing model-context budget, not a message-count or turn-duration limit. Unseen inputs stay durable.
        if (requestBytes({ role: 'user', content: JSON.stringify(makeContent()) }) > maxBytes) { messages.pop(); break; }
        direct ||= addressed(event);
        inputs.get(String(row.id))!.state = 'injected';
        const at = this.clock();
        persist(() => channelRun(this.store, "UPDATE channel_turn_inputs SET state='injected',injected_at=? WHERE turn_id=? AND source_event=?", at, turn, row.id));
      }
      for (const item of pendingSchedules) {
        if (!availableSchedule(item)) continue;
        scheduledTimers.push(describeSchedule(item));
        if (requestBytes({ role: 'user', content: JSON.stringify(makeContent()) }) > maxBytes) { scheduledTimers.pop(); break; }
        scheduleInputs.get(item.run_id)!.state = 'injected';
        const at = this.clock();
        persist(() => channelTransaction(this.store, async () => {
          await channelRun(this.store, "UPDATE channel_turn_schedule_inputs SET state='injected',injected_at=? WHERE turn_id=? AND run_id=?", at, turn, item.run_id);
          await channelRun(this.store, "UPDATE channel_schedule_runs SET was_injected=1, updated_at=? WHERE id=? AND state='running'", at, item.run_id);
        }));
      }
      return (messages.length || scheduledTimers.length) ? { content: makeContent(), direct } : undefined;
    } };
  }
  private async returnInput(turn: string, row: Row): Promise<void> {
    await channelRun(this.store, "UPDATE channel_inbox SET state=?,conversation_id=NULL,message_id=NULL,error=NULL WHERE id=? AND state IN ('merged','completed') AND message_id=?", row.needs_reply ? 'queued' : 'completed', row.id, turn);
    await channelRun(this.store, "UPDATE channel_turn_inputs SET state='released' WHERE turn_id=? AND source_event=?", turn, row.id);
  }
  private async returnScheduleInput(turn: string, runId: string, wasInjected: boolean): Promise<void> {
    const now = this.clock();
    await channelRun(this.store, "UPDATE channel_turn_schedule_inputs SET state='released' WHERE turn_id=? AND run_id=?", turn, runId);
    const updated = wasInjected
      ? await channelRun(this.store, "UPDATE channel_schedule_runs SET turn_id=NULL, pending_dispatch=1, was_injected=1, engine_owner=NULL, updated_at=? WHERE id=? AND state='running'", now, runId)
      : await channelRun(this.store, "UPDATE channel_schedule_runs SET turn_id=NULL, pending_dispatch=1, engine_owner=NULL, updated_at=? WHERE id=? AND state='running'", now, runId);
    if (updated.changes) await notifyChannelWork(this.store);
  }
  async release(turn: string, undelivered = false): Promise<void> {
    await channelTransaction(this.store, async () => {
      for (const row of await channelAll(this.store, `SELECT i.*,m.needs_reply FROM channel_turn_inputs m JOIN channel_inbox i ON i.id=m.source_event WHERE m.turn_id=? AND m.state IN ('pending','injected'${undelivered?",'answered'":''}) FOR UPDATE OF m`, turn)) await this.returnInput(turn, row);
      for (const row of await channelAll(this.store, "SELECT run_id,state FROM channel_turn_schedule_inputs WHERE turn_id=? AND state IN ('pending','injected') FOR UPDATE", turn)) {
        await this.returnScheduleInput(turn, String(row.run_id), row.state === 'injected');
      }
    });
  }
  async complete(turn: string, outbox?: string): Promise<void> {
    await channelRun(this.store, "UPDATE channel_inbox SET state='completed' WHERE state='merged' AND message_id=?", turn);
    await channelRun(this.store, "UPDATE channel_turn_inputs SET state='answered',outbox_id=? WHERE turn_id=? AND state IN ('pending','injected')", outbox ?? null, turn);
  }
  /** The ledger rows of the inputs' messages, read at once: chat and message id → row. */
  private async ledgerRows(inputs: { chat_id: unknown; event: ChannelEvent }[], columns: string): Promise<Map<string, Row>> {
    const keyOf = (chat: unknown, message: unknown) => String(chat) + '\0' + String(message);
    if (!inputs.length) return new Map();
    const rows = await channelAll(this.store, `SELECT chat_id,message_id,${columns} FROM channel_messages WHERE (chat_id,message_id) IN (SELECT * FROM unnest(?::text[],?::text[]))`,
      inputs.map(input => String(input.chat_id)), inputs.map(input => String(input.event.message_id ?? '')));
    return new Map(rows.map(row => [keyOf(row.chat_id, row.message_id), row]));
  }
  /** Private conversation history must keep supplemental user selections, not only the first request and final answer. */
  async history(turn: string): Promise<Json[]> {
    const inputs = (await channelAll(this.store, "SELECT i.*,m.chat_id FROM channel_turn_inputs m JOIN channel_inbox i ON i.id=m.source_event WHERE m.turn_id=? AND m.needs_reply=1 AND m.state='answered' ORDER BY i.created_at,i.seq", turn))
      .map(row => ({ row, chat_id: row.chat_id, event: this.event(row) }));
    const ledger = await this.ledgerRows(inputs, '*');
    return inputs.flatMap(({ row, event }) => {
      const current = ledger.get(String(row.chat_id) + '\0' + String(event.message_id));
      if (!current || current.deleted || current.sensitive) return [];
      const message = this.store.secrets.open(current.payload, 'channel-message:' + row.chat_id + ':' + event.message_id);
      return [{ message_id: event.message_id, sender_id: event.actor_id,
        ...messageRelationFields({ parent_id: current.parent_id || event.parent_id, root_id: current.root_id || event.root_id, thread_id: current.thread_id || event.thread_id }),
        content: String(message.content).slice(0, 4000) }];
    });
  }
  async list(turn: string, senderName?: (event: ChannelEvent) => string | undefined | Promise<string | undefined>): Promise<Json[]> {
    const inputs = (await channelAll(this.store, `SELECT m.*,i.payload FROM channel_turn_inputs m JOIN channel_inbox i ON i.id=m.source_event WHERE m.turn_id=? ORDER BY i.created_at,i.seq`, turn))
      .map(row => ({ row, chat_id: row.chat_id, event: this.event({ ...row, id: row.source_event }) }));
    const ledger = await this.ledgerRows(inputs, 'deleted,sensitive');
    return Promise.all(inputs.map(async ({ row, event }) => {
      const current = ledger.get(String(row.chat_id) + '\0' + String(event.message_id));
      const visible = current && !current.deleted && !current.sensitive;
      const name = visible ? await senderName?.(event) : undefined;
      return { message_id: event.message_id, sender_id: event.actor_id, ...(name ? { sender_name: name } : {}), needs_reply: !!row.needs_reply, is_direct_mention: !!visible && directMention(event),
        mentions: visible ? event.mentions ?? [] : [], state: row.state, created_at: row.created_at, injected_at: row.injected_at };
    }));
  }
}
