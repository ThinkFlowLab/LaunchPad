import type { Row, Store } from '../storage/database.js';
import { fail } from '../core/security.js';
import type { FeishuAdapter } from './feishu.js';
import { MentionGate, mentionIds } from './mentions.js';
import { channelRun } from './repo.js';
import { channelAll, channelGet } from './repo.js';

// Display names of the people in a chat, best effort, so an assistant can tell its speakers apart by name. The open_id is the
// identity; a name is display data only: it can repeat, change, or be missing (external members outside the installation's
// directory). Sources, in order: the directory (contact API, internal users only), then the group's own member list.
const directoryTtl = 24 * 3600_000, directoryRetry = 3600_000, rosterTtl = 10 * 60_000, rosterRetry = 60_000;
// A turn waits at most this long for missing names before it starts; lookups still running finish into the cache.
const resolveWait = 2500, lookupBatch = 20;
export interface ChatPerson { id: string; tenant: string }
export interface ChatMember extends ChatPerson { name?: string }

export class ChannelMembers {
  private readonly pending = new Map<string, Promise<void>>();
  constructor(private readonly store: Store, private readonly adapter: (c: Row, guard: () => void) => FeishuAdapter, private readonly clock = () => Date.now()) {
  }
  /**
   * The group's cached member list and the directory names of the connector (of `people` only, when given), read in one
   * query. The names are tiny rows of the people who spoke to the bot; a namer is made once per turn or view.
   */
  private async snapshot(chat: Row, people?: readonly ChatPerson[]): Promise<{ row?: Row; members?: ChatMember[]; names: Map<string, string> }> {
    const only = people ? ' AND (u.tenant,u.actor_id) IN (SELECT * FROM unnest(?::text[],?::text[]))' : '';
    const [result] = await channelAll(this.store, `SELECT r.chat_id,r.members,r.refreshed_at,r.last_error,(SELECT coalesce(json_agg(json_build_array(u.tenant,u.actor_id,u.name)),'[]')
      FROM channel_user_names u WHERE u.connector_id=? AND u.name IS NOT NULL${only}) AS names FROM (SELECT 1) one LEFT JOIN channel_chat_rosters r ON r.chat_id=?`,
      chat.connector_id, ...(people ? [people.map(p => p.tenant), people.map(p => p.id)] : []), chat.id);
    const names = new Map((JSON.parse(String(result!.names)) as [string, string, string][]).map(([tenant, id, name]) => [tenant + '\0' + id, name]));
    const row = result!.chat_id === null ? undefined : result!;
    const members = row?.members ? this.store.secrets.open(row.members, 'channel-roster:' + chat.id).members as unknown as ChatMember[] : undefined;
    return { ...(row ? { row } : {}), ...(members ? { members } : {}), names };
  }
  /** Directory names first, then the group member list's. */
  private static name(snapshot: { members?: ChatMember[]; names: Map<string, string> }): (person: ChatPerson) => string | undefined {
    return person => snapshot.names.get(person.tenant + '\0' + person.id) ?? snapshot.members?.find(m => m.id === person.id && m.tenant === person.tenant)?.name;
  }
  /**
   * The best known display name: the directory's, else the group member list's, read once for the namer. Passing the
   * people it will be asked about reads only their directory names.
   */
  async namer(chat: Row, people?: readonly ChatPerson[]): Promise<(person: ChatPerson) => string | undefined> {
    return ChannelMembers.name(await this.snapshot(chat, people));
  }
  private static roster(snapshot: { row?: Row; members?: ChatMember[]; names: Map<string, string> }): { members: ChatMember[]; refreshed_at: number; last_error?: string } | undefined {
    const { row, members } = snapshot;
    if (!row || !members) return undefined;
    const name = ChannelMembers.name(snapshot);
    return { members: members.map(m => { const known = name(m); return known ? { ...m, name: known } : m; }), refreshed_at: row.refreshed_at, ...(row.last_error ? { last_error: row.last_error } : {}) };
  }
  /** Cached members of a group, directory names preferred, and when the list was read; undefined before the first read. */
  async roster(chat: Row): Promise<{ members: ChatMember[]; refreshed_at: number; last_error?: string } | undefined> {
    return ChannelMembers.roster(await this.snapshot(chat));
  }
  /**
   * Who a message to this group may really mention (#1529): its members as last read from Feishu, and the sender being
   * answered. Returns the best known name ('' when unnamed), or undefined for anyone else. Reads the cache once.
   */
  async mentionable(chat: Row, sender?: ChatPerson): Promise<(id: string) => string | undefined> {
    const snapshot = await this.snapshot(chat), name = ChannelMembers.name(snapshot);
    const members = chat.chat_type === 'group' ? ChannelMembers.roster(snapshot)?.members ?? [] : [];
    return id => {
      const member = members.find(m => m.id === id);
      if (member) return member.name ?? '';
      return sender?.id && sender.id === id ? name(sender) ?? '' : undefined;
    };
  }
  /**
   * A gate for one outgoing message: when it names someone the cached list does not know, re-read a stale list first (at
   * most once per rosterTtl), so a person who just joined can be mentioned. A failed read leaves the cached list in charge.
   */
  async mentionGate(chat: Row, sender: ChatPerson | undefined, text: string): Promise<MentionGate> {
    let known = await this.mentionable(chat, sender);
    if (chat.chat_type === 'group' && mentionIds(text).some(id => known(id) === undefined)) {
      await this.members(chat).catch(() => {});
      known = await this.mentionable(chat, sender);
    }
    return new MentionGate(known);
  }
  /** Mark a group's member list stale (members changed, bot removed); names stay usable until the next read. */
  async stale(chat: string): Promise<void> { await channelRun(this.store, 'UPDATE channel_chat_rosters SET refreshed_at=0,attempted_at=0 WHERE chat_id=?', chat); }
  async forgetConnector(connector: string): Promise<void> {
    await channelRun(this.store, 'DELETE FROM channel_user_names WHERE connector_id=?', connector);
    await channelRun(this.store, 'DELETE FROM channel_chat_rosters WHERE chat_id IN (SELECT id FROM channel_chats WHERE connector_id=?)', connector);
  }
  /**
   * Fill in missing or stale names for these people. Never throws: names only help reading. Waits at most `wait` ms; work still
   * in flight completes into the cache for later steps and turns.
   */
  async resolve(chat: Row, people: ChatPerson[], wait = resolveWait): Promise<void> {
    const work = this.lookup(chat, people).catch(() => {});
    if (wait <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, wait); })]);
    clearTimeout(timer);
  }
  /** The group's member list for the assistant, re-read from Feishu when older than rosterTtl. */
  async members(chat: Row): Promise<{ members: ChatMember[]; refreshed_at: number; error?: string }> {
    if (chat.chat_type !== 'group') fail(400, 'channel_group_required');
    const cached = (await channelGet(this.store, 'SELECT refreshed_at,attempted_at FROM channel_chat_rosters WHERE chat_id=?', chat.id));
    if (!cached || this.clock() - cached.refreshed_at > rosterTtl && this.clock() - cached.attempted_at > rosterRetry) await this.refreshRoster(chat).catch(() => {});
    const snapshot = await this.snapshot(chat), roster = ChannelMembers.roster(snapshot);
    if (!roster) return { members: [], refreshed_at: 0, error: snapshot.row?.last_error ?? 'channel_members_unavailable' };
    return { members: roster.members, refreshed_at: roster.refreshed_at, ...(roster.last_error ? { error: roster.last_error } : {}) };
  }
  private async lookup(chat: Row, people: ChatPerson[]): Promise<void> {
    const now = this.clock(), unique = [...new Map(people.filter(p => p.id && p.tenant).map(p => [p.tenant + ':' + p.id, p])).values()];
    const internal = unique.filter(p => p.tenant === chat.installation_tenant);
    // What the directory cache has of these people, in one query.
    const records = new Map((internal.length ? await channelAll(this.store, `SELECT tenant,actor_id,name,refreshed_at FROM channel_user_names WHERE connector_id=?
      AND (tenant,actor_id) IN (SELECT * FROM unnest(?::text[],?::text[]))`, chat.connector_id, internal.map(p => p.tenant), internal.map(p => p.id)) : [])
      .map(row => [row.tenant + '\0' + row.actor_id, row]));
    // The installation's token reads only its own directory: external members are never looked up there.
    const due = internal.filter(p => {
      const row = records.get(p.tenant + '\0' + p.id);
      return !row || (row.name ? now - row.refreshed_at > directoryTtl : now - row.refreshed_at > directoryRetry);
    }).slice(0, lookupBatch);
    for (let i = 0; i < due.length; i += 5) await Promise.all(due.slice(i, i + 5).map(p => this.directory(chat, p)));
    // Whoever the directory could not name (external members, a missing permission) falls back to the group's member list.
    const name = await this.namer(chat, unique);
    if (chat.chat_type === 'group' && unique.some(p => !name(p))) {
      const cached = (await channelGet(this.store, 'SELECT refreshed_at,attempted_at FROM channel_chat_rosters WHERE chat_id=?', chat.id));
      if (!cached || now - cached.refreshed_at > rosterTtl && now - cached.attempted_at > rosterRetry) await this.refreshRoster(chat);
    }
  }
  /** The chat's enabled connector, and a check that it is still the same one: run it after a read, before writing what it read. */
  private async connector(chat: Row): Promise<{ connector: Row; check: () => Promise<void> }> {
    const connector = (await channelGet(this.store, 'SELECT * FROM channel_connectors WHERE id=? AND enabled=1', chat.connector_id));
    if (!connector) return fail(403, 'channel_connector_inactive');
    // A name read with a replaced credential or app must not land in this connector's cache.
    return { connector, check: async () => {
      const current = (await channelGet(this.store, 'SELECT revision,credential_ref FROM channel_connectors WHERE id=? AND enabled=1', chat.connector_id));
      if (!current || current.revision !== connector.revision || current.credential_ref !== connector.credential_ref) fail(409, 'channel_configuration_changed');
    } };
  }
  private directory(chat: Row, person: ChatPerson): Promise<void> {
    const key = chat.connector_id + ':' + person.tenant + ':' + person.id, running = this.pending.get(key);
    if (running) return running;
    const work = (async () => {
      let name: string | null = null;
      try { const { connector, check } = await this.connector(chat); name = await this.adapter(connector, () => {}).userName(person.id); await check(); }
      catch { name = null; }
      await channelRun(this.store, `INSERT INTO channel_user_names VALUES(?,?,?,?,?) ON CONFLICT(connector_id,tenant,actor_id) DO UPDATE SET
        name=COALESCE(excluded.name,channel_user_names.name),refreshed_at=excluded.refreshed_at`, chat.connector_id, person.tenant, person.id, name, this.clock());
    })().finally(() => this.pending.delete(key));
    this.pending.set(key, work); return work;
  }
  private refreshRoster(chat: Row): Promise<void> {
    const key = 'roster:' + chat.id, running = this.pending.get(key);
    if (running) return running;
    const work = (async () => {
      await channelRun(this.store, `INSERT INTO channel_chat_rosters(chat_id,attempted_at) VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET attempted_at=excluded.attempted_at`, chat.id, this.clock());
      try {
        const { connector, check } = await this.connector(chat);
        const members = await this.adapter(connector, () => {}).audience(chat.chat_id);
        await check();
        await channelRun(this.store, 'UPDATE channel_chat_rosters SET members=?,refreshed_at=?,last_error=NULL WHERE chat_id=?',
          this.store.secrets.seal({ members }, 'channel-roster:' + chat.id), this.clock(), chat.id);
      } catch (error) {
        await channelRun(this.store, 'UPDATE channel_chat_rosters SET last_error=? WHERE chat_id=?', (error as any)?.code ?? 'channel_members_unavailable', chat.id);
        throw error;
      }
    })().finally(() => this.pending.delete(key));
    this.pending.set(key, work); return work;
  }
}
